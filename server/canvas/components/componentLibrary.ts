import {
  stableJson,
  findComponent,
  isDeleted,
  type ComponentDef,
  type LibraryChange,
  type LibraryComponent,
} from '../../../shared/components.ts'
import type { LibraryChangeEntry } from '../../../shared/api/components.ts'
import { sameMarkup, sameMarkupList } from '../../../shared/attrAngles.ts'
import type { Canvas } from '../../../shared/types.ts'
import { libraryLandingPageId } from '../../../shared/pages.ts'
import {
  LibraryAdoptError,
  linkedDef,
  nestedRefs,
  snapshotMatches,
  type LibraryOrigin,
} from '../../../shared/libraryCommands.ts'
import { topFolder } from '../../../shared/folders.ts'
import { readWorkspaceFolders, workspaceCanvasIds, type WorkspaceFolders } from '../../workspaces/accessReads.ts'
import * as persist from '../../db/persist.ts'
import { recordUndo, storeRow } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { billingEnabled } from '../../workspaces/billing.ts'
import { workspaceActive } from '../../workspaces/workspaceBilling.ts'
import { getWorkspace } from '../../workspaces/workspaces.ts'

/**
 * Workspace component libraries: what each library canvas has published, and
 * how a canvas in the same workspace takes a published component up. A canvas
 * is a library while it has published snapshots; it serves the workspace it is
 * in, unless it sits in a private folder: then only that folder (`serves`).
 * Mirrored in memory like components, since frame writes read it.
 * Spec: .context/specs/workspace-component-library.md.
 */

const published = new Map<string, LibraryComponent[]>()

/** Replace a canvas's publication (none = it publishes nothing). Journaled like every store
 *  write (server/db/writes/journal.ts): undone with the operation, its rows written at the commit. */
function setPublished(canvasId: string, next: LibraryComponent[]) {
  const before = published.get(canvasId)
  if (next.length) published.set(canvasId, next)
  else published.delete(canvasId)
  /* a canvas of its workspace reaches into its libraries (`contentReachOf`) */
  store.reachChanged()
  recordUndo(() => {
    if (published.get(canvasId) !== (next.length ? next : undefined)) return
    if (before) published.set(canvasId, before)
    else published.delete(canvasId)
  })
}

export async function hydrateLibraries(): Promise<void> {
  published.clear()
  for (const snapshot of await persist.loadLibraryComponents()) {
    const list = published.get(snapshot.canvasId)
    if (list) list.push(snapshot)
    else published.set(snapshot.canvasId, [snapshot])
  }
}

interface WorkspaceHeld extends WorkspaceFolders {
  /** is it on a live plan (`workspaceActive`)? */
  active: boolean
}

/** The folders and the plan of each workspace with a canvas open, by its id. Which libraries serve
 *  a canvas (`librariesForCanvas`) is asked in the middle of a frame write, which cannot wait for
 *  Postgres, so both are read before it, where the canvas is opened, and read again by the next
 *  opening once 10 s have passed or a change of access or billing was stored
 *  (`WorkspaceFolders.current`). */
const heldWorkspaces = new Map<string, WorkspaceHeld>()

/** Undefined when what is held may still be used, else its read. */
function holdWorkspace(workspaceId: string): Promise<void> | undefined {
  if (heldWorkspaces.get(workspaceId)?.current()) return undefined
  return Promise.all([readWorkspaceFolders(workspaceId), workspaceActive(workspaceId)]).then(([read, active]) => {
    /* one that began before such a change never replaces one that began after it */
    if (read.current() || !heldWorkspaces.get(workspaceId)?.current())
      heldWorkspaces.set(workspaceId, { ...read, active })
  })
}

/** Wired by server/wiring.ts: a canvas's workspace is held from when its content is read, on a server
 *  with a library to serve it or plans that say who may have one, and let go once no canvas of it
 *  is in memory (store.keepPerCanvas). */
export const libraryWorkspaces = {
  load(canvasId: string): Promise<void> | undefined {
    const workspaceId = store.canvasIfLoaded(canvasId)?.workspaceId
    return workspaceId && (published.size || billingEnabled()) ? holdWorkspace(workspaceId) : undefined
  },
  evict() {
    const open = new Set([...store.canvases.values()].map((canvas) => canvas.workspaceId))
    for (const workspaceId of heldWorkspaces.keys()) if (!open.has(workspaceId)) heldWorkspaces.delete(workspaceId)
  },
}

/** What a canvas has published, whether or not anyone may use it right now. */
export function publishedOn(canvasId: string): LibraryComponent[] {
  return published.get(canvasId) ?? []
}

export function isLibrary(canvasId: string): boolean {
  return publishedOn(canvasId).length > 0
}

/** The other canvases reading this canvas's components and tokens reaches into
 *  (`store.loadContent` has theirs in memory with its own): the canvases its linked
 *  components came from, and its workspace's libraries. Not the canvases that use it when it
 *  is a library: the few answers that read those load them where they are asked
 *  (`workspaceCanvases`). A library is told by its canvas in memory: one that is not is of
 *  another workspace, or was read in by `openWorkspaceLibraries` before this is asked. */
export function contentReachOf(canvas: Canvas): Set<string> {
  const reach = new Set<string>()
  for (const def of canvas.components ?? []) if (def.source) reach.add(def.source.canvasId)
  if (canvas.workspaceId) {
    for (const [canvasId, components] of published) {
      if (components.length && store.canvasIfLoaded(canvasId)?.workspaceId === canvas.workspaceId) reach.add(canvasId)
    }
  }
  reach.delete(canvas.id)
  return reach
}

/** The libraries of the canvas's workspace that left memory, read again
 *  (store.loadOthers), so `contentReachOf` and `librariesForCanvas` find them. Which workspace
 *  such a library is in is asked of the canvases' rows, and only when one is not in memory.
 *  Answers the libraries that could not be read, for the store to ask again next time. */
export async function openWorkspaceLibraries(canvas: Pick<Canvas, 'workspaceId'>): Promise<ReadonlySet<string>> {
  if (!canvas.workspaceId) return new Set()
  const away = [...published.keys()].filter((canvasId) => !store.canvasIfLoaded(canvasId))
  if (!away.length) return new Set()
  const inWorkspace = new Set(await workspaceCanvasIds(canvas.workspaceId))
  return store.loadOthers(
    away.filter((canvasId) => inWorkspace.has(canvasId)),
    { tolerant: true },
  )
}

/** Every canvas of a workspace, listed from Postgres, with its components in memory: the
 *  canvases asked whether they use one of its libraries (server/canvas/components/componentActions.ts
 *  `libraryConsumers`). One whose actor is away has no components to show, so it uses nothing. */
export async function workspaceCanvases(workspaceId: string): Promise<Canvas[]> {
  const [ids] = await Promise.all([workspaceCanvasIds(workspaceId), holdWorkspace(workspaceId)])
  const unavailable = await store.loadOthers(ids, { tolerant: true })
  return ids.flatMap((id) => (unavailable.has(id) ? [] : (store.getCanvas(id) ?? [])))
}

/** Where a library canvas opens: see `libraryLandingPageId`. Reads frame
 *  metadata only, so it needs no frame HTML loaded. */
export function landingPageOf(canvas: Canvas): string | undefined {
  const snapshots = publishedOn(canvas.id)
  if (!snapshots.length) return undefined
  return libraryLandingPageId(
    canvas,
    snapshots.map((snapshot) => snapshot.id),
  )
}

/** Why a canvas cannot publish or use a library, or null when it can: libraries
 *  belong to a workspace whose plan is live (every workspace, with billing off). */
export function libraryBlock(
  canvas: Pick<Canvas, 'workspaceId'>,
): { reason: 'no_workspace' } | { reason: 'plan_required'; workspaceId: string } | null {
  if (!canvas.workspaceId) return { reason: 'no_workspace' }
  const workspace = getWorkspace(canvas.workspaceId)
  if (!workspace) return { reason: 'no_workspace' }
  const active = heldWorkspaces.get(workspace.id)?.active ?? !billingEnabled()
  return active ? null : { reason: 'plan_required', workspaceId: workspace.id }
}

export interface Library {
  canvasId: string
  name: string
  components: LibraryComponent[]
}

type LibraryUser = Pick<Canvas, 'id' | 'workspaceId' | 'folderId'>

/** The top-level folder a canvas is filed under: null on its workspace's top
 *  level, undefined when its folder is gone or was never read. */
function rootOf(canvas: Pick<Canvas, 'workspaceId' | 'folderId'>) {
  if (!canvas.folderId) return null
  const held = heldWorkspaces.get(canvas.workspaceId ?? '')
  return held && topFolder(held.folders, canvas.folderId)
}

/** Does this library canvas serve that one? Only inside one workspace, and
 *  never past the folder that hides it: a library the whole workspace can open
 *  (its top level, or a top-level folder open to everyone) serves all of it,
 *  one in a private folder only the canvases under that same folder, so its
 *  components never reach people the folder keeps it from. It goes by the
 *  canvas, like fonts, so a guest editing a canvas has its libraries too. */
export function serves(source: Pick<Canvas, 'workspaceId' | 'folderId'>, canvas: LibraryUser): boolean {
  if (!canvas.workspaceId || source.workspaceId !== canvas.workspaceId) return false
  const root = rootOf(source)
  if (root === null) return true
  if (!root) return false
  return root.access !== 'none' || rootOf(canvas)?.id === root.id
}

/** The libraries a canvas designs with: every other canvas of its workspace
 *  that has published and serves it (`serves`). */
export function librariesForCanvas(canvas: LibraryUser): Library[] {
  if (libraryBlock(canvas)) return []
  return libraries(canvas.workspaceId, (source) => source.id !== canvas.id && serves(source, canvas))
}

/** Every library of a workspace, wherever it is filed, for its settings page,
 *  which shows each person the ones they can open. */
export function librariesOfWorkspace(workspaceId: string): Library[] {
  if (libraryBlock({ workspaceId })) return []
  return libraries(workspaceId, () => true)
}

/** Over the library canvases in memory: the workspace's are, once its canvas is open (its
 *  reach, `contentReachOf`) or its canvases are read (`workspaceCanvases`); those of other
 *  workspaces may not be. */
function libraries(workspaceId: string | undefined, keep: (source: Canvas) => boolean): Library[] {
  const found: Library[] = []
  for (const [canvasId, components] of published) {
    if (!components.length) continue
    const source = store.canvasIfLoaded(canvasId)
    if (!source || source.workspaceId !== workspaceId || !keep(source)) continue
    /* its components are not in memory (its actor did not answer when this canvas was
       opened): the library is left out until it does, rather than failing this canvas */
    const defs = store.componentsIfLoaded(canvasId)
    if (!defs) continue
    /* a component its library has deleted is published only as what others are built from
       (see `publication`): it comes along with them, and is not offered on its own */
    const offered = components.filter((entry) => !isDeleted(defs.find((def) => def.id === entry.id)))
    if (offered.length) found.push({ canvasId, name: source.name, components: offered })
  }
  return found.sort((a, b) => a.name.localeCompare(b.name))
}

/** Published components a canvas could use under this name or id, across its libraries. */
export function findInLibraries(canvas: LibraryUser, ref: string): LibraryComponent[] {
  return librariesForCanvas(canvas).flatMap((library) =>
    library.components.filter((entry) => snapshotMatches(entry, ref)),
  )
}

function publishedSnapshot(canvasId: string, componentId: string): LibraryComponent | undefined {
  return publishedOn(canvasId).find((entry) => entry.id === componentId)
}

/** The snapshot a linked definition follows, while its library still serves this canvas. */
export function originOf(canvas: LibraryUser, def: ComponentDef): LibraryComponent | undefined {
  if (!def.source?.library) return undefined
  const source = store.getCanvas(def.source.canvasId)
  if (!source || !serves(source, canvas)) return undefined
  return publishedSnapshot(def.source.canvasId, def.source.componentId)
}

/* ------------------------------------------------------------------ */
/* Publishing                                                          */
/* ------------------------------------------------------------------ */

/** Which other library each nested component of a definition is linked to, on its canvas today. */
function nestedSources(canvasId: string, def: ComponentDef): Record<string, string> | undefined {
  const defs = store.getComponents(canvasId)
  const sources: Record<string, string> = {}
  for (const ref of nestedRefs(def.template)) {
    const nested = findComponent(defs, ref)
    if (nested?.source?.library) sources[nested.id] = nested.source.canvasId
  }
  return Object.keys(sources).length ? sources : undefined
}

function sameAsPublished(canvasId: string, def: ComponentDef, snapshot: LibraryComponent): boolean {
  return (
    stableJson(nestedSources(canvasId, def) ?? {}) === stableJson(snapshot.nested ?? {}) &&
    def.name === snapshot.name &&
    def.description === snapshot.description &&
    /* as markup, not as text: one of the two may have been serialized again since (shared/attrAngles.ts) */
    sameMarkup(def.template, snapshot.template) &&
    def.css === snapshot.css &&
    sameMarkupList(def.head, snapshot.head) &&
    JSON.stringify(def.props) === JSON.stringify(snapshot.props) &&
    JSON.stringify(def.slots) === JSON.stringify(snapshot.slots) &&
    JSON.stringify(def.code ?? null) === JSON.stringify(snapshot.code ?? null)
  )
}

/** The canvas's own component, with a design to show. */
function ownDesign(def: ComponentDef): boolean {
  return !def.source?.library && def.rev > 0 && !!def.template
}

/** A component a library canvas can publish: its own, with a design to show, and in use. */
export function publishable(def: ComponentDef): boolean {
  return ownDesign(def) && !isDeleted(def)
}

/** Everything a publication of this canvas holds: the components it can publish, and the
 *  deleted ones those are built from. A deleted component is frozen, not gone: a published
 *  Card that nests a deleted Button still renders that Button, so a canvas using the Card
 *  needs the Button's snapshot too. It rides along as a dependency only (never offered on
 *  its own, see `librariesForCanvas`), and leaves the publication when nothing in use is
 *  built from it any more. */
function publication(canvas: Canvas): ComponentDef[] {
  const inUse = (canvas.components ?? []).filter(publishable)
  const frozen = withDependencies(
    canvas,
    inUse.map((def) => def.id),
  ).filter((def) => isDeleted(def) && ownDesign(def))
  return [...inUse, ...frozen]
}

/** What publishing this canvas now would do, component by component. */
export function libraryChanges(canvas: Canvas): LibraryChangeEntry[] {
  const snapshots = publishedOn(canvas.id)
  const local = publication(canvas)
  const entries: LibraryChangeEntry[] = local.map((def) => {
    const snapshot = snapshots.find((entry) => entry.id === def.id)
    const change: LibraryChange = !snapshot
      ? 'new'
      : sameAsPublished(canvas.id, def, snapshot)
        ? 'unchanged'
        : 'changed'
    return { id: def.id, name: def.name, change }
  })
  for (const snapshot of snapshots) {
    if (!local.some((def) => def.id === snapshot.id))
      entries.push({ id: snapshot.id, name: snapshot.name, change: 'removed' })
  }
  return entries
}

/** The chosen components and everything they are built from, by id. */
function withDependencies(canvas: Canvas, ids: readonly string[]): ComponentDef[] {
  const defs = canvas.components ?? []
  const seen = new Map<string, ComponentDef>()
  const stack = [...ids]
  for (let ref = stack.pop(); ref; ref = stack.pop()) {
    const def = findComponent(defs, ref)
    if (!def || seen.has(def.id)) continue
    seen.set(def.id, def)
    stack.push(...nestedRefs(def.template))
  }
  return [...seen.values()]
}

/** `previous` is what was published before: a publication's `rev` only ever
 *  rises, since a change that leaves the canvas's own revision alone (a
 *  description, the code mapping, head tags) must still reach the canvases
 *  using it, and they tell an update by a higher `rev`. */
function snapshotOf(
  canvasId: string,
  def: ComponentDef,
  by: string,
  at: number,
  previous: LibraryComponent | undefined,
): LibraryComponent {
  return {
    canvasId,
    id: def.id,
    name: def.name,
    description: def.description,
    template: def.template,
    css: def.css,
    rawCss: def.rawCss,
    head: def.head,
    props: def.props,
    slots: def.slots,
    ...(def.code ? { code: def.code } : {}),
    ...(nestedSources(canvasId, def) ? { nested: nestedSources(canvasId, def) } : {}),
    rev: previous ? Math.max(def.rev, previous.rev + 1) : def.rev,
    publishedAt: at,
    publishedBy: by,
  }
}

export interface PublishResult {
  published: LibraryChangeEntry[]
  removed: LibraryChangeEntry[]
}

/** Publish the chosen components (all publishable ones when none are named),
 *  each with what it is built from. A published component the canvas no longer
 *  has stops being offered. Entitlement is the caller's check. */
export function publishLibrary(canvas: Canvas, ids: readonly string[] | undefined, by: string): PublishResult {
  const all = publication(canvas)
  /* the chosen ones and what they are built from, deleted dependencies included */
  const chosen = withDependencies(canvas, ids ?? all.map((def) => def.id)).filter((def) => all.includes(def))
  const before = publishedOn(canvas.id)
  const changes = libraryChanges(canvas)
  const changeOf = (id: string) => changes.find((entry) => entry.id === id)
  const result: PublishResult = {
    published: chosen.flatMap((def) => {
      const entry = changeOf(def.id)
      return entry && entry.change !== 'unchanged' ? [entry] : []
    }),
    removed: changes.filter((entry) => entry.change === 'removed'),
  }
  const at = Date.now()
  const next = before.filter((entry) => !result.removed.some((gone) => gone.id === entry.id))
  for (const def of chosen) {
    if (changeOf(def.id)?.change === 'unchanged') continue
    const index = next.findIndex((entry) => entry.id === def.id)
    const snapshot = snapshotOf(canvas.id, def, by, at, next[index])
    if (index === -1) next.push(snapshot)
    else next[index] = snapshot
    storeRow(canvas.id, (rows) => persist.saveLibraryComponent(rows, snapshot))
  }
  for (const { id } of result.removed)
    storeRow(canvas.id, (rows) => persist.deleteLibraryComponent(rows, canvas.id, id))
  next.sort((a, b) => a.name.localeCompare(b.name))
  setPublished(canvas.id, next)
  return result
}

/** Stop offering some published components, or the whole library. Canvases
 *  already using them keep their definition and every instance. */
export function unpublishLibrary(canvasId: string, ids?: readonly string[]): LibraryComponent[] {
  const before = publishedOn(canvasId)
  const gone = ids ? before.filter((entry) => ids.includes(entry.id)) : before
  for (const { id } of gone) storeRow(canvasId, (rows) => persist.deleteLibraryComponent(rows, canvasId, id))
  const kept = before.filter((entry) => !gone.includes(entry))
  setPublished(canvasId, kept)
  return gone
}

/** The canvas is gone: so is what it published, here as in the database (where
 *  the rows go with the canvas's own). Not a withdrawal anyone is told about. */
export function forgetLibrary(canvasId: string) {
  setPublished(canvasId, [])
}

/* ------------------------------------------------------------------ */
/* Using                                                               */
/* ------------------------------------------------------------------ */

export { LibraryAdoptError }

/** A snapshot read as a definition, for rendering it where no canvas holds it yet. */
export function snapshotAsDef(snapshot: LibraryComponent): ComponentDef {
  return linkedDef(snapshot, snapshot.name, snapshot.publishedBy, Date.now())
}

/** A nested component its own library does not publish: a library can be built
 *  out of another's components (a Plan card around the design system's Button).
 *  The publication recorded which library each of those came from, and that is
 *  the one resolved against. An id alone would not do, since a copied canvas
 *  shares ids and two libraries can publish different designs under one; nor
 *  would the library canvas's link as it is today, which can have moved since. */
function publishedElsewhere(entry: LibraryComponent, ref: string): LibraryComponent | undefined {
  const from = entry.nested?.[ref]
  if (!from) return undefined
  /* not in memory: not a library of this workspace (those are, with any canvas of it open) */
  const source = store.canvasIfLoaded(from)
  if (!source || source.workspaceId !== store.getCanvas(entry.canvasId)?.workspaceId) return undefined
  return publishedSnapshot(from, ref)
}

/** The snapshot and every published component it is built from, dependencies first. */
export function snapshotClosure(snapshot: LibraryComponent): LibraryComponent[] {
  const seen = new Map<string, LibraryComponent>()
  const visit = (entry: LibraryComponent) => {
    if (seen.has(entry.id)) return
    seen.set(entry.id, entry)
    for (const ref of nestedRefs(entry.template)) {
      const nested =
        publishedOn(entry.canvasId).find((candidate) => snapshotMatches(candidate, ref)) ??
        publishedElsewhere(entry, ref)
      if (nested) visit(nested)
    }
  }
  visit(snapshot)
  return [...seen.values()].reverse()
}

/** The library's own definition of a published component, when it is in memory: one that is
 *  not (a library that left the workspace and was never read) says nothing about deletion. */
export function libraryOrigin(entry: LibraryComponent): LibraryOrigin {
  return store.componentsIfLoaded(entry.canvasId)?.find((candidate) => candidate.id === entry.id)
}
