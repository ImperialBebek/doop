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
import { workspaceCanvasIds } from '../../workspaces/accessReads.ts'
import * as persist from '../../db/persist.ts'
import { recordUndo, storeRow } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { heldWorkspace, holdWorkspace } from '../heldWorkspaces.ts'
import { billingEnabled } from '../../workspaces/billing.ts'
import { publicationOf, setPublication } from '../../db/publication.ts'

/** Journaled like every store write (server/db/writes/journal.ts): undone with the operation, its
 *  rows written at the commit. */
function publish(canvas: Canvas, next: LibraryComponent[]) {
  const before = publicationOf(canvas)
  setPublication(canvas, next)
  /* a canvas of its workspace reaches into its libraries (`contentReachOf`) */
  store.content.reachChanged()
  recordUndo(() => {
    if (publicationOf(canvas) === next) setPublication(canvas, before)
  })
}

/** What a canvas in memory has published, whether or not anyone may use it right now. */
export function publishedOn(canvasId: string): LibraryComponent[] {
  const canvas = store.canvasIfLoaded(canvasId)
  return canvas ? publicationOf(canvas) : []
}

export function isLibrary(canvasId: string): boolean {
  return publishedOn(canvasId).length > 0
}

/** Loading a library does not require loading its consumers. Include only canvases this one reads from. */
export function contentReachOf(canvas: Canvas): Set<string> {
  const reach = new Set<string>()
  for (const def of canvas.components ?? []) if (def.source) reach.add(def.source.canvasId)
  if (canvas.workspaceId) {
    for (const other of store.canvases.values()) {
      if (other.workspaceId === canvas.workspaceId && publicationOf(other).length) reach.add(other.id)
    }
  }
  reach.delete(canvas.id)
  return reach
}

/** Return unavailable libraries so a later load can retry them. */
export async function openWorkspaceLibraries(canvas: Pick<Canvas, 'workspaceId'>): Promise<ReadonlySet<string>> {
  if (!canvas.workspaceId) return new Set()
  return store.content.loadOthers(await persist.libraryCanvasIds(canvas.workspaceId), { tolerant: true })
}

/** Unavailable canvases are absent, so the usage list can be incomplete. */
export async function workspaceCanvases(workspaceId: string): Promise<Canvas[]> {
  const [ids] = await Promise.all([workspaceCanvasIds(workspaceId), holdWorkspace(workspaceId)])
  const unavailable = await store.content.loadOthers(ids, { tolerant: true })
  return ids.flatMap((id) => (unavailable.has(id) ? [] : (store.getCanvas(id) ?? [])))
}

/** Where a library canvas opens: see `libraryLandingPageId`. Reads frame
 *  metadata only, so it needs no frame HTML loaded. */
export function landingPageOf(canvas: Canvas): string | undefined {
  const snapshots = publicationOf(canvas)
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
  const { workspaceId } = canvas
  if (!workspaceId) return { reason: 'no_workspace' }
  const active = heldWorkspace(workspaceId)?.active ?? !billingEnabled()
  return active ? null : { reason: 'plan_required', workspaceId }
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
  const held = heldWorkspace(canvas.workspaceId ?? '')
  return held && topFolder(held.folders, canvas.folderId)
}

/** Access follows the consuming canvas. A private library may only serve canvases under the same folder root. */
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

function libraries(workspaceId: string | undefined, keep: (source: Canvas) => boolean): Library[] {
  const found: Library[] = []
  for (const source of store.canvases.values()) {
    if (source.workspaceId !== workspaceId || !publicationOf(source).length || !keep(source)) continue
    /* its components are not in memory (its actor did not answer when this canvas was
       opened): the library is left out until it does, rather than failing this canvas */
    const defs = store.componentsIfLoaded(source.id)
    if (!defs) continue
    /* a component its library has deleted is published only as what others are built from
       (see `publication`): it comes along with them, and is not offered on its own */
    const offered = publicationOf(source).filter((entry) => !isDeleted(defs.find((def) => def.id === entry.id)))
    if (offered.length) found.push({ canvasId: source.id, name: source.name, components: offered })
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

/** Frozen dependencies must travel with their parents even after soft deletion. */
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
  const snapshots = publicationOf(canvas)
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

/** Publication revisions must advance even for changes that leave the component revision unchanged. */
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

/** The caller must check publication rights. */
export function publishLibrary(canvas: Canvas, ids: readonly string[] | undefined, by: string): PublishResult {
  const all = publication(canvas)
  /* the chosen ones and what they are built from, deleted dependencies included */
  const chosen = withDependencies(canvas, ids ?? all.map((def) => def.id)).filter((def) => all.includes(def))
  const before = publicationOf(canvas)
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
  publish(canvas, next)
  return result
}

/** Stop offering some published components, or the whole library. Canvases
 *  already using them keep their definition and every instance. */
export function unpublishLibrary(canvas: Canvas, ids?: readonly string[]): LibraryComponent[] {
  const before = publicationOf(canvas)
  const gone = ids ? before.filter((entry) => ids.includes(entry.id)) : before
  for (const { id } of gone) storeRow(canvas.id, (rows) => persist.deleteLibraryComponent(rows, canvas.id, id))
  publish(
    canvas,
    before.filter((entry) => !gone.includes(entry)),
  )
  return gone
}

/* ------------------------------------------------------------------ */
/* Using                                                               */
/* ------------------------------------------------------------------ */

export { LibraryAdoptError }

/** A snapshot read as a definition, for rendering it where no canvas holds it yet. */
export function snapshotAsDef(snapshot: LibraryComponent): ComponentDef {
  return linkedDef(snapshot, snapshot.name, snapshot.publishedBy, Date.now())
}

/** Resolve nested dependencies against the recorded source library. Copies can share IDs. */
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
