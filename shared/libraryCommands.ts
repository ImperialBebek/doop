import { serializeOuter } from 'parse5'
import {
  ComponentError,
  checkCapacity,
  checkCommandIds,
  fail,
  freeNameIn,
  requireComponent,
  updateComponentIn,
  writeNewMain,
  type CommandIds,
  type ComponentCommandStore,
} from './componentCommands.ts'
import { parseTemplateRoot, setAttr } from './componentEngine.ts'
import {
  MAX_COMPONENTS,
  MAX_COMPONENT_NAME,
  activeComponents,
  findComponent,
  isDeleted,
  type ComponentDef,
  type ComponentIssue,
  type LibraryComponent,
} from './components.ts'
import { referencedTokens, tokensUsedBy, type DesignToken } from './designTokens.ts'
import { InvalidCommandError, isRecord } from './frameCommands.ts'
import { blankComponent, bumpRevision, type FrameWriteStore, type LibraryAdoption } from './framePipeline.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/**
 * What a canvas takes from elsewhere: a component its workspace library publishes, taken up by
 * a write that names it or on request, an update a library published pulled, the library's
 * tokens those name, and a component copied from another canvas. The rules are here, over the
 * component commands' store (shared/componentCommands.ts), so the server (over its memory,
 * server/canvas/components/componentLibrary.ts and server/canvas/components/componentActions.ts) and a canvas actor's dry run
 * (over its SQLite, actors/actorComponentStore.ts) take the same definitions and tokens.
 *
 * What only the server knows (which libraries a canvas may use, whether its plan allows it,
 * which publication a name resolves to, what a library canvas holds) it resolves and hands
 * over (`LibraryAttachment`): published snapshots never change, so what it attaches is what the
 * canvas takes, whenever it lands (.context/plans/actor-owns-writes.md, section 4). The actor
 * checks inside its transaction what the canvas itself decides: a local name wins, a canvas
 * holds at most `MAX_COMPONENTS`, an id that is the canvas's own is never replaced.
 * Spec: .context/specs/workspace-component-library.md.
 */

/** A library's component could not be taken up here: an id that is this canvas's own, or no room. */
export class LibraryAdoptError extends Error {}

/** The components a template nests, by the name or id it names them with. */
export function nestedRefs(template: string): string[] {
  return [...template.matchAll(/component="([^"]+)"/g)].map((match) => match[1]!)
}

/** Does this snapshot answer to this name or id? */
export function snapshotMatches(snapshot: Pick<LibraryComponent, 'id' | 'name'>, ref: string): boolean {
  return snapshot.id === ref || snapshot.name.toLowerCase() === ref.trim().toLowerCase()
}

/** The name itself when no component here has it, else "<name> (library)", "<name> (library 2)", … */
function freeLibraryName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) return name
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' (library)' : ` (library ${n})`
    const candidate = `${name.slice(0, MAX_COMPONENT_NAME - suffix.length).trimEnd()}${suffix}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}

/** A published component as a linked definition with no main of its own, under `name`. */
export function linkedDef(snapshot: LibraryComponent, name: string, by: string, now: number): ComponentDef {
  return {
    id: snapshot.id,
    name,
    description: snapshot.description,
    template: snapshot.template,
    css: snapshot.css,
    rawCss: snapshot.rawCss,
    head: snapshot.head,
    props: snapshot.props,
    slots: snapshot.slots,
    /* the publication's own number: a linked definition changes only by taking a
       newer publication, so one count serves both and instance markers read true */
    rev: snapshot.rev,
    mainFrameId: null,
    history: [],
    ...(snapshot.code ? { code: snapshot.code } : {}),
    source: { canvasId: snapshot.canvasId, componentId: snapshot.id, rev: snapshot.rev, library: true },
    createdAt: now,
    updatedAt: now,
    updatedBy: by,
  }
}

/** What a library canvas holds of a component it published, where that is known: whether it
 *  has deleted it since. Unknown (a library that was never read) says nothing about deletion. */
export type LibraryOrigin = Pick<ComponentDef, 'status' | 'deletedAt' | 'deletedBy'> | undefined

/**
 * The adoption rule: what a canvas holding `local` gains by taking up a published component
 * whose closure (it and everything it is built from, dependencies first) is `closure`. The
 * ones it links already are left as they are, since an update is pulled on request; each new
 * one is linked to its publication under a name free here; one its library has deleted comes
 * deleted, there only for what is built from it to render. Throws before anything is decided
 * when an id here is the canvas's own component (a copied canvas shares ids), or the canvas
 * would hold more than `MAX_COMPONENTS`. The caller saves what this answers, in order. `now`
 * is the host's clock.
 */
export function adoptionOf(
  local: readonly ComponentDef[],
  closure: readonly LibraryComponent[],
  by: string,
  originOf: (entry: LibraryComponent) => LibraryOrigin,
  now: number,
): ComponentDef[] {
  const missing = closure.filter((entry) => {
    const existing = local.find((def) => def.id === entry.id)
    if (existing && existing.source?.canvasId !== entry.canvasId)
      throw new LibraryAdoptError(
        `this canvas already has its own component “${existing.name}” (${existing.id}), shared with the library because one canvas was copied from the other; edit it here instead`,
      )
    return !existing
  })
  if (local.length + missing.length > MAX_COMPONENTS)
    throw new LibraryAdoptError(`a canvas holds at most ${MAX_COMPONENTS} components`)
  const taken = new Set(local.map((def) => def.name.toLowerCase()))
  return missing.map((entry) => {
    const linked = linkedDef(entry, freeLibraryName(entry.name, taken), by, now)
    /* one its library has deleted comes only as what another is built from: it is deleted
       here too, so it renders inside that component and is not there to be used by itself */
    const origin = originOf(entry)
    const def: ComponentDef = isDeleted(origin)
      ? { ...linked, status: 'deleted', deletedAt: origin?.deletedAt ?? now, deletedBy: origin?.deletedBy ?? by }
      : linked
    if (!isDeleted(def)) taken.add(def.name.toLowerCase())
    return def
  })
}

/** A linked definition takes its library's published state: a new revision here, carried to
 *  every instance like any change to a main. */
function relinked(def: ComponentDef, snapshot: LibraryComponent, by: string, now: number): ComponentDef {
  const bumped = bumpRevision(def, by, now)
  const next: ComponentDef = {
    ...bumped,
    /* a link's revision is the publication it shows, so a frame's markers and the
       library agree on the number; never below the next local one, for links
       made before the two were kept together */
    rev: Math.max(bumped.rev, snapshot.rev),
    description: snapshot.description,
    template: snapshot.template,
    css: snapshot.css,
    rawCss: snapshot.rawCss,
    head: snapshot.head,
    props: snapshot.props,
    slots: snapshot.slots,
    source: { canvasId: snapshot.canvasId, componentId: snapshot.id, rev: snapshot.rev, library: true },
  }
  if (snapshot.code) next.code = snapshot.code
  else delete next.code
  return next
}

/** `adoptionOf` for a command, whose refusal is a `ComponentError`. */
function adoptOrFail(
  store: Pick<ComponentCommandStore, 'components' | 'by' | 'now'>,
  closure: readonly LibraryComponent[],
  originOf: (entry: LibraryComponent) => LibraryOrigin,
): ComponentDef[] {
  try {
    return adoptionOf(store.components(), closure, store.by, originOf, store.now())
  } catch (error) {
    if (error instanceof LibraryAdoptError) fail(error.message)
    throw error
  }
}

/** What a name the canvas lacks resolves to, as a host's resolver says: the publication's
 *  closure (the component itself last), the issue it is (more than one library publishes it),
 *  or nothing (no library the canvas may use publishes it). */
export type NameResolution = { closure: readonly LibraryComponent[] } | { issue: ComponentIssue } | undefined

/**
 * A frame write met a name the canvas lacks (`FrameWriteStore.missingComponent`): take up what
 * it resolves to. The one rule for every host; each supplies only its resolver (the server its
 * libraries, an actor what the server attached) and its clock. An issue is said; a closure is
 * adopted by `adoptionOf` and saved, listed in `adoption.added`, and the component it names
 * answered; a closure that cannot be taken up (an id that is the canvas's own, no room) is the
 * `unknown_component` issue it always was.
 */
export function takeUpNamed(
  store: Pick<FrameWriteStore, 'components' | 'saveComponent'>,
  resolved: NameResolution,
  adoption: LibraryAdoption,
  issues: ComponentIssue[],
  originOf: (entry: LibraryComponent) => LibraryOrigin,
  now: number,
): ComponentDef | undefined {
  if (!resolved) return undefined
  if ('issue' in resolved) {
    issues.push(resolved.issue)
    return undefined
  }
  let added: ComponentDef[]
  try {
    added = adoptionOf(store.components(), resolved.closure, adoption.by, originOf, now)
  } catch (error) {
    if (!(error instanceof LibraryAdoptError)) throw error
    issues.push({ code: 'unknown_component', message: error.message })
    return undefined
  }
  for (const def of added) store.saveComponent(def)
  adoption.added.push(...added)
  const id = resolved.closure.at(-1)!.id
  return store.components().find((def) => def.id === id)
}

/** Every definition `origin` is built from, it first, in the order a copy walks them: by the
 *  names its templates nest, as `find` resolves them where it lives. */
export function reachableFrom(origin: ComponentDef, find: (ref: string) => ComponentDef | undefined): ComponentDef[] {
  const seen = new Map<string, ComponentDef>()
  const stack = [origin]
  for (let def = stack.pop(); def; def = stack.pop()) {
    if (seen.has(def.id)) continue
    seen.set(def.id, def)
    for (const ref of nestedRefs(def.template)) {
      const dependency = find(ref)
      if (dependency) stack.push(dependency)
    }
  }
  return [...seen.values()]
}

/* ------------------------------------------------------------------ */
/* The library's tokens a linked component names                       */
/* ------------------------------------------------------------------ */

/** The library tokens these linked components name and the canvas (holding `have`) lacks, by
 *  name. `tokensOf` is what each source canvas has (undefined: not known, so nothing). */
export function libraryTokensMissing(
  have: readonly Pick<DesignToken, 'name'>[],
  adopted: readonly ComponentDef[],
  tokensOf: (canvasId: string) => readonly DesignToken[] | undefined,
): DesignToken[] {
  const held = new Set(have.map((token) => token.name))
  const missing = new Map<string, DesignToken>()
  for (const def of adopted) {
    if (!def.source) continue
    const used = tokensUsedBy(`${def.template}\n${def.css}`, tokensOf(def.source.canvasId) ?? [])
    for (const token of used) if (!held.has(token.name)) missing.set(token.name, token)
  }
  return [...missing.values()]
}

/** The definitions a carry is for, in the order the command names them: the tokens are created
 *  in that order on every host, whatever order each lists its definitions in. */
export function carriedFor(defs: readonly ComponentDef[], ids: readonly string[]): ComponentDef[] {
  return ids.flatMap((id) => defs.find((def) => def.id === id) ?? [])
}

/** Tokens ordered so each comes after the ones its values read: an alias is refused while
 *  what it points at does not exist yet. */
function aliasesLast(tokens: readonly DesignToken[]): DesignToken[] {
  const placed = new Set<string>()
  const ordered: DesignToken[] = []
  const names = new Set(tokens.map((token) => token.name))
  const reads = (token: DesignToken) =>
    [token.value, ...Object.values(token.themes ?? {})].flatMap(referencedTokens).filter((name) => names.has(name))
  let waiting = [...tokens]
  while (waiting.length) {
    const ready = waiting.filter((token) => reads(token).every((name) => placed.has(name)))
    /* a cycle cannot be ordered: hand the rest over and let each be refused on its own */
    const next = ready.length ? ready : waiting
    for (const token of next) {
      placed.add(token.name)
      ordered.push(token)
    }
    waiting = waiting.filter((token) => !placed.has(token.name))
  }
  return ordered
}

/** The tokens to create for these missing ones, as a create-tokens batch takes them. */
export function libraryTokenInputs(missing: readonly DesignToken[]) {
  return aliasesLast(missing).map(({ name, type, value, themes, description }) => ({
    name,
    type,
    value,
    ...(themes ? { themes } : {}),
    ...(description ? { description } : {}),
  }))
}

/* ------------------------------------------------------------------ */
/* What the server attaches                                            */
/* ------------------------------------------------------------------ */

/** A published snapshot, by its library canvas and id. */
export interface SnapshotKey {
  canvasId: string
  id: string
}

/**
 * What the server resolved for a command that takes components from elsewhere, handed to a host
 * that cannot resolve it itself (a canvas actor): the published snapshots, which never change,
 * and what the canvas's libraries are to it now. Built by server/canvas/components/libraryAttachment.ts.
 */
export interface LibraryAttachment {
  /** the published snapshots the rest names, each once */
  snapshots?: LibraryComponent[]
  /** names a write needs that the canvas lacks: the publication each resolves to (its closure,
   *  dependencies first, the component itself last), why it does not (`issue`: published by
   *  more than one library), or neither (published by none the canvas may use). A name not
   *  listed was not asked about: a host meeting one answers `needs` again */
  names?: { ref: string; closure?: SnapshotKey[]; issue?: ComponentIssue }[]
  /** linked definitions' publications as their libraries serve this canvas now: the closure
   *  of the latest (the component itself last), or null when it is no longer published here.
   *  One not listed has no publication the server knows of */
  origins?: { component: string; closure: SnapshotKey[] | null }[]
  /** snapshots whose library has deleted the component since (published as what another is
   *  built from) */
  deleted?: (SnapshotKey & { deletedAt?: number; deletedBy?: string })[]
  /** the library tokens these snapshots and definitions name, per library canvas */
  tokens?: { canvasId: string; tokens: DesignToken[] }[]
  /** a copy's source canvas, read by the caller's right to read it: the definitions a copy
   *  reads (each stylesheet as this canvas takes it, the source's fonts carried), in its order */
  source?: { canvasId: string; components: ComponentDef[] }
}

/** A snapshot's key, one string per library canvas and id. */
export const snapshotKey = ({ canvasId, id }: SnapshotKey) => `${canvasId}\u0000${id}`

/** An attachment read: lookups over what the server sent. */
export class AttachedLibrary {
  private readonly snapshots = new Map<string, LibraryComponent>()
  private readonly deleted = new Map<string, { deletedAt?: number; deletedBy?: string }>()

  readonly attachment: LibraryAttachment

  constructor(attachment: LibraryAttachment) {
    this.attachment = attachment

    for (const snapshot of attachment.snapshots ?? []) this.snapshots.set(snapshotKey(snapshot), snapshot)
    for (const entry of attachment.deleted ?? []) this.deleted.set(snapshotKey(entry), entry)
  }

  private closure(keys: readonly SnapshotKey[]): LibraryComponent[] {
    return keys.map((key) => {
      const snapshot = this.snapshots.get(snapshotKey(key))
      if (!snapshot) throw new InvalidCommandError(`library snapshot ${key.id} on ${key.canvasId} was not attached`)
      return snapshot
    })
  }

  /** What a name the canvas lacks resolves to (`NameResolution`), or `unasked` when the server
   *  was not asked about it (a name only an adopted component's template names). */
  named(ref: string): NameResolution | 'unasked' {
    const entry = this.attachment.names?.find((candidate) => candidate.ref === ref)
    if (!entry) return 'unasked'
    if (entry.issue) return { issue: entry.issue }
    return entry.closure?.length ? { closure: this.closure(entry.closure) } : undefined
  }

  /** The linked definitions with a newer publication waiting, in the order the server listed
   *  them (`origins`), so every host pulls them in one order whatever order it keeps them in. */
  waiting(defs: readonly ComponentDef[]): ComponentDef[] {
    const listed = (this.attachment.origins ?? []).flatMap(
      (entry) => defs.find((def) => def.id === entry.component) ?? [],
    )
    return waitingUpdates(listed, (def) => this.originClosure(def.id)?.at(-1))
  }

  /** The closure of the publication a linked definition follows; undefined: none. */
  originClosure(componentId: string): LibraryComponent[] | undefined {
    const entry = this.attachment.origins?.find((candidate) => candidate.component === componentId)
    return entry?.closure?.length ? this.closure(entry.closure) : undefined
  }

  readonly origin = (entry: LibraryComponent): LibraryOrigin => {
    const deleted = this.deleted.get(snapshotKey(entry))
    return deleted ? { status: 'deleted', ...deleted } : undefined
  }

  readonly tokensOf = (canvasId: string): readonly DesignToken[] | undefined =>
    this.attachment.tokens?.find((entry) => entry.canvasId === canvasId)?.tokens
}

/* ------------------------------------------------------------------ */
/* The commands                                                        */
/* ------------------------------------------------------------------ */

/** What `pullLinked` reports of the frames that follow: a following frame keeps its sign-off. */
export interface FollowingFrame {
  id: string
  name: string
  approvalLost: boolean
}

/** Take up a published component (and what it is built from) on this canvas; a no-op for what
 *  it links already. Answers the definition. */
export function adoptIn(
  store: ComponentCommandStore,
  closure: readonly LibraryComponent[],
  originOf: (entry: LibraryComponent) => LibraryOrigin,
): ComponentDef {
  const added = adoptOrFail(store, closure, originOf)
  for (const def of added) store.saveComponent(def)
  store.announceAdopted(added)
  return requireComponent(store, closure.at(-1)!.id)
}

/**
 * Bring a linked definition up to what its library publishes now (`closure`, the publication
 * itself last; undefined when it no longer publishes it here): the whole tree, since a nested
 * component can move without this one moving and this one can start using new ones. All of
 * it fits, or nothing is written. `quiet` leaves the activity line to the caller.
 */
export function pullLinked(
  store: ComponentCommandStore,
  def: ComponentDef,
  closure: readonly LibraryComponent[] | undefined,
  originOf: (entry: LibraryComponent) => LibraryOrigin,
  quiet = false,
): { component: ComponentDef; updated: boolean; changed: string[]; frames: FollowingFrame[] } {
  return store.unit(() => {
    if (!closure) fail(`its library no longer publishes “${def.name}”; it stays as it is here`)
    /* all of it fits, or none of it is written: a pull refused half way would leave
       some definitions on the new publication and their instances on the old one */
    const before = store.components()
    let missing = 0
    for (const snapshot of closure) {
      const local = before.find((candidate) => candidate.id === snapshot.id)
      if (!local) missing += 1
      else if (!local.source?.library || local.source.canvasId !== snapshot.canvasId)
        fail(
          `this update is built from “${snapshot.name}”, and this canvas has a component of its own under that id (“${local.name}”, ${local.id}; one canvas was copied from the other), so nothing was changed. Rename is not enough: detach or delete that component here first, or keep the version this canvas has.`,
        )
    }
    if (before.length + missing > MAX_COMPONENTS)
      fail(
        `this update needs ${missing} more component${missing === 1 ? '' : 's'}, and a canvas holds at most ${MAX_COMPONENTS}; nothing was changed`,
      )
    const changed: ComponentDef[] = []
    const added: ComponentDef[] = []
    for (const snapshot of closure) {
      const local = store.components().find((candidate) => candidate.id === snapshot.id)
      if (!local) {
        const adopted = adoptOrFail(store, [snapshot], originOf)
        for (const entry of adopted) store.saveComponent(entry)
        added.push(...adopted)
      } else if (
        /* a component this canvas deleted is frozen at the design it had: a pull of what is
           built from it (or of anything else) leaves its template, CSS and revision alone */
        !isDeleted(local) &&
        local.source?.library &&
        local.source.canvasId === snapshot.canvasId &&
        local.source.rev < snapshot.rev
      ) {
        const next = relinked(local, snapshot, store.by, store.now())
        store.saveComponent(next)
        changed.push(next)
      }
    }
    store.announceAdopted(added)
    let frames: FollowingFrame[] = []
    if (changed.length) {
      /* before the instances are rewritten, so each frame's token block has what the new CSS names */
      store.carryLibraryTokens(changed)
      const following = new Map<string, FollowingFrame>()
      for (const entry of changed)
        for (const frame of store.usage(entry.id).frames)
          following.set(frame.id, { id: frame.id, name: frame.name, approvalLost: false })
      frames = [...following.values()]
      store.queuePropagation(changed)
      if (!quiet)
        store.log(`updated ${changed.map((entry) => `“${entry.name}”`).join(', ')} from the workspace library`)
    }
    return {
      component: requireComponent(store, def.id),
      updated: changed.length > 0 || added.length > 0,
      /* what moved, for a caller reporting on it */
      changed: changed.map((entry) => entry.name),
      /* the frames queued to follow: they are rewritten in the background, one per tick */
      frames,
    }
  })
}

/** The linked components on a canvas whose library has published something newer
 *  (`originOf`: the publication each follows while its library still serves the canvas). */
export function waitingUpdates(
  defs: readonly ComponentDef[],
  originOf: (def: ComponentDef) => Pick<LibraryComponent, 'rev'> | undefined,
): ComponentDef[] {
  return activeComponents(defs).filter((def) => {
    const origin = def.source?.library ? originOf(def) : undefined
    return !!origin && !!def.source && origin.rev > def.source.rev
  })
}

/** Pull one library's waiting updates into the canvas, each its own unit: a refusal part of the
 *  way keeps what was pulled before it, and is answered. */
export function pullLibraryIn(
  waiting: readonly ComponentDef[],
  libraryCanvasId: string,
  pull: (def: ComponentDef) => ReturnType<typeof pullLinked>,
): { updated: string[]; frames: Map<string, boolean>; refusal?: string } {
  const updated = new Set<string>()
  const frames = new Map<string, boolean>()
  let refusal: string | undefined
  try {
    for (const def of waiting) {
      if (def.source?.canvasId !== libraryCanvasId) continue
      const pulled = pull(def)
      for (const name of pulled.changed) updated.add(name)
      for (const frame of pulled.frames) frames.set(frame.id, frame.approvalLost || frames.get(frame.id) === true)
    }
  } catch (error) {
    if (!(error instanceof ComponentError)) throw error
    refusal = error.message
  }
  return { updated: [...updated], frames, ...(refusal === undefined ? {} : { refusal }) }
}

/* ---- a component copied from another canvas ---- */

/** The canvas a copy comes from, as the copy reads it. */
export interface CopySource {
  canvasId: string
  /** a definition there by id or name, deleted ones too (as the engine resolves one there) */
  find(ref: string): ComponentDef | undefined
  /** its stylesheet as this canvas takes it (the source's library fonts carried) */
  css(def: ComponentDef): string
}

/** A source attached by the server: its definitions, each stylesheet already as this canvas takes it. */
function attachedSource(source: NonNullable<LibraryAttachment['source']>): CopySource {
  return {
    canvasId: source.canvasId,
    find: (ref) => findComponent(source.components, ref),
    css: (def) => def.rawCss,
  }
}

/** What an import has done so far, so a refusal part of the way can be told truly. */
export interface ImportProgress {
  seen: Set<string>
  /** what it has done since its last sub-commit: undone if it is refused now */
  pending: string[]
  /** what its sub-commits have made permanent */
  kept: string[]
}

export const newImportProgress = (): ImportProgress => ({ seen: new Set(), pending: [], kept: [] })

/** A canvas and its copies share component ids. The same id here, not pulled from this source, is
 *  this canvas's own component: importing over it would replace its main and every instance.
 *  Checked for the whole set before anything is written, so a refusal leaves nothing half imported. */
function refuseSiblings(store: ComponentCommandStore, source: CopySource, origin: ComponentDef) {
  const local = store.components()
  for (const def of reachableFrom(origin, source.find)) {
    const existing = local.find((candidate) => candidate.id === def.id)
    if (existing && existing.source?.canvasId !== source.canvasId)
      fail(
        `this canvas already has its own component “${existing.name}” (${existing.id}), shared with canvas ${source.canvasId} because one was copied from the other; importing would replace it, so edit it here instead`,
      )
  }
}

/** A component already here was brought up to date: a complete update, which stays whatever
 *  happens next (a sub-commit on the server), along with everything done before it. */
function keepImportProgress(store: ComponentCommandStore, progress: ImportProgress) {
  progress.kept.push(...progress.pending)
  progress.pending = []
  /* not awaited: when it is undone, the operation is over and fails at its end */
  void store.checkpoint()
}

/** Copy `origin` and what it is built from into this canvas, each linked to its origin; one
 *  here already is brought up to its origin's revision. Whether anything changed. */
function importDependencies(
  store: ComponentCommandStore,
  source: CopySource,
  origin: ComponentDef,
  progress: ImportProgress,
): boolean {
  if (progress.seen.has(origin.id)) return false
  progress.seen.add(origin.id)
  let changed = false
  for (const ref of nestedRefs(origin.template)) {
    /* deleted ones too: a component built from a deleted one still renders it, frozen */
    const dependency = source.find(ref)
    if (dependency && importDependencies(store, source, dependency, progress)) changed = true
  }
  const existing = store.components().find((def) => def.id === origin.id)
  if (!existing && isDeleted(origin)) {
    /* deleted at its source: copied as it stands, still deleted and with no main, so it is
       there for what is built from it to render and not to be used by itself */
    const now = store.now()
    const frozen: ComponentDef = {
      ...origin,
      rawCss: source.css(origin),
      mainFrameId: null,
      history: [],
      source: { canvasId: source.canvasId, componentId: origin.id, rev: origin.rev },
      createdAt: now,
      updatedAt: now,
      updatedBy: store.by,
    }
    store.saveComponent(frozen)
    progress.pending.push(`“${frozen.name}” imported`)
    store.broadcast(frozen)
    return true
  }
  if (existing) {
    /* deleted here: frozen, whatever its origin has become */
    if (isDeleted(existing)) return changed
    if (existing.source?.canvasId === source.canvasId && existing.source.rev === origin.rev) return changed
    pullCopy(store, existing, origin, source)
    progress.pending.push(`“${existing.name}” updated`)
    keepImportProgress(store, progress)
    return true
  }
  checkCapacity(store)
  const def = blankComponent(() => origin.id, {
    id: origin.id,
    name: freeNameIn(store.components(), origin.name),
    description: origin.description,
    props: origin.props,
    ...(origin.code ? { code: origin.code } : {}),
    source: { canvasId: source.canvasId, componentId: origin.id, rev: origin.rev },
    by: store.by,
    now: store.now(),
  })
  const root = parseTemplateRoot(origin.template)
  if (!root) fail(`component “${origin.name}” has no markup`)
  store.saveComponent({ ...def, head: origin.head })
  progress.pending.push(`“${def.name}” imported`)
  setAttr(root, DOOP_ATTR.component, def.id)
  writeNewMain(store, { ...def, head: origin.head }, serializeOuter(root), source.css(origin))
  store.log(`imported component “${def.name}” from a library`)
  return true
}

/** A copied component takes its origin's design, as an update of its main here. */
function pullCopy(store: ComponentCommandStore, local: ComponentDef, origin: ComponentDef, source: CopySource) {
  store.unit(() =>
    updateComponentIn(store, local.id, {
      html: origin.template,
      css: source.css(origin),
      head: origin.head,
      props: origin.props,
      description: origin.description,
    }),
  )
  const saved = requireComponent(store, local.id)
  store.saveComponent({ ...saved, source: { canvasId: source.canvasId, componentId: origin.id, rev: origin.rev } })
}

/** Copy a component from another canvas (`ref` an active one there), refused whole when an id
 *  here is the canvas's own. One unit; what a sub-commit kept is in `progress`. */
export function importCopy(
  store: ComponentCommandStore,
  source: CopySource,
  ref: string,
  progress: ImportProgress,
): ComponentDef {
  const origin = activeIn(source, ref)
  if (!origin) fail(`no component “${ref}” on canvas ${source.canvasId}`)
  refuseSiblings(store, source, origin)
  store.unit(() => importDependencies(store, source, origin, progress))
  return requireComponent(store, origin.id)
}

/** A component there that is not deleted, by id or name (shared/componentCommands.ts `activeComponent`). */
function activeIn(source: CopySource, ref: string): ComponentDef | undefined {
  const found = source.find(ref)
  return found && !isDeleted(found) ? found : undefined
}

/** Bring a copied component up to its origin as it is now. One unit; whether it changed. */
export function syncCopy(
  store: ComponentCommandStore,
  def: ComponentDef,
  source: CopySource | undefined,
  progress: ImportProgress,
): boolean {
  if (!def.source || !source || source.canvasId !== def.source.canvasId)
    fail('this account cannot read that library canvas')
  const origin = activeIn(source, def.source.componentId)
  if (!origin) fail('its library no longer has this component')
  /* the whole tree: a nested component can move without this one moving, and this one can start using new ones */
  return store.unit(() => importDependencies(store, source, origin, progress))
}

/* ------------------------------------------------------------------ */
/* The library commands as a host that cannot resolve libraries runs  */
/* them (a canvas actor), with what the server attached                */
/* ------------------------------------------------------------------ */

/** The library commands of the canvas write entry (server/canvas/canvasWrites.ts `LibraryWrite`), as a
 *  host takes them with what the server resolved attached (`library`). `by` is the writer's
 *  name; `ids` what a copy writes under (its mains' frames, a Components page, the seed). */
export type LibraryCommand = (
  | { type: 'import-component'; from: string; component: string }
  | { type: 'sync-component'; component: string }
  | { type: 'sync-library-updates' }
  /** `from`: the library canvas; `fromName` its name, for the activity line */
  | { type: 'pull-library'; from: string; fromName: string }
  | { type: 'carry-library-tokens'; components: string[] }
) & { by: string; ids?: CommandIds; library: LibraryAttachment }

const LIBRARY_COMMAND_TYPES: readonly string[] = [
  'import-component',
  'sync-component',
  'sync-library-updates',
  'pull-library',
  'carry-library-tokens',
] satisfies LibraryCommand['type'][]

export const isLibraryCommand = (command: { type?: unknown }): boolean =>
  typeof command.type === 'string' && LIBRARY_COMMAND_TYPES.includes(command.type)

/** What a library command came to. */
export type LibraryOutcome =
  | { type: 'import-component'; component: ComponentDef }
  | { type: 'sync-component'; component: ComponentDef; updated: boolean }
  | { type: 'sync-library-updates'; waiting: number; updated: ComponentDef[] }
  | { type: 'pull-library'; updated: string[]; frames: Map<string, boolean>; refusal?: string }
  | { type: 'carry-library-tokens'; adopted: ComponentDef[] }

/** One component brought up to its origin: a library's publication, or a copy's source. */
function syncIn(
  store: ComponentCommandStore,
  ref: string,
  library: AttachedLibrary,
  progress: ImportProgress,
  quiet = false,
): { component: ComponentDef; updated: boolean } {
  const def = requireComponent(store, ref)
  if (!def.source) fail(`“${def.name}” was not imported from a library`)
  if (def.source.library) {
    const { component, updated } = pullLinked(store, def, library.originClosure(def.id), library.origin, quiet)
    return { component, updated }
  }
  const source = library.attachment.source && attachedSource(library.attachment.source)
  const updated = syncCopy(store, def, source, progress)
  return { component: requireComponent(store, def.id), updated }
}

/** Run a library command over a store, with what the server attached (`library`, read from the
 *  command by the store that runs it), as the server's local host runs it. A refusal is a
 *  `ComponentError`; the command was checked where it arrived (`checkLibraryCommand`). The
 *  tokens a pull or an import brings are carried by the store (`carryLibraryTokens`);
 *  `carry-library-tokens` answers the definitions to carry for. */
export function runLibraryCommand(
  store: ComponentCommandStore,
  command: LibraryCommand,
  library: AttachedLibrary,
): LibraryOutcome {
  switch (command.type) {
    case 'import-component': {
      const named = library.named(command.component)
      if (named && named !== 'unasked' && 'closure' in named)
        return { type: command.type, component: store.unit(() => adoptIn(store, named.closure, library.origin)) }
      const source = command.library.source
      if (!source || source.canvasId !== command.from)
        fail(`no component “${command.component}” on canvas ${command.from}`)
      return {
        type: command.type,
        component: importCopy(store, attachedSource(source), command.component, newImportProgress()),
      }
    }
    case 'sync-component':
      return { type: command.type, ...syncIn(store, command.component, library, newImportProgress()) }
    case 'sync-library-updates': {
      const waiting = library.waiting(store.components())
      /* all of them or none. One pulled with an earlier one has nothing left to pull */
      const updated = store.unit(() =>
        waiting.flatMap((def) => {
          const result = syncIn(store, def.id, library, newImportProgress())
          return result.updated ? [result.component] : []
        }),
      )
      return { type: command.type, waiting: waiting.length, updated }
    }
    case 'pull-library': {
      const waiting = library.waiting(store.components())
      const pulled = pullLibraryIn(waiting, command.from, (def) =>
        pullLinked(store, def, library.originClosure(def.id), library.origin, true),
      )
      if (pulled.updated.length)
        store.log(
          `updated ${pulled.updated.map((name) => `“${name}”`).join(', ')} from the workspace library “${command.fromName}”, which was updated on every canvas using it`,
        )
      return { type: command.type, ...pulled }
    }
    case 'carry-library-tokens':
      return { type: command.type, adopted: carriedFor(store.components(), command.components) }
  }
}

/* ------------------------------------------------------------------ */
/* Shapes, checked where they arrive                                   */
/* ------------------------------------------------------------------ */

const isText = (value: unknown): value is string => typeof value === 'string'

function checkKeys(value: unknown, what: string, attached?: ReadonlySet<string>) {
  if (!Array.isArray(value) || !value.every((key) => isRecord(key) && isText(key.canvasId) && isText(key.id)))
    throw new InvalidCommandError(`${what} is not a list of snapshot keys`)
  /* a closure names only snapshots the attachment carries */
  if (attached && !value.every((key: SnapshotKey) => attached.has(snapshotKey(key))))
    throw new InvalidCommandError(`${what} names a snapshot that is not attached`)
}

function checkDefinitionShape(value: unknown, what: string) {
  if (!isRecord(value)) throw new InvalidCommandError(`${what} is not an object`)
  for (const field of ['id', 'name', 'template', 'css', 'rawCss'] as const)
    if (!isText(value[field])) throw new InvalidCommandError(`${what}.${field} is not a string`)
  for (const field of ['head', 'props', 'slots'] as const)
    if (!Array.isArray(value[field])) throw new InvalidCommandError(`${what}.${field} is not a list`)
  if (!Number.isFinite(value.rev)) throw new InvalidCommandError(`${what}.rev is not a number`)
}

/** An attachment as the server sends it, or an `InvalidCommandError` saying what is wrong. */
function checkLibraryAttachment(value: unknown): asserts value is LibraryAttachment {
  if (!isRecord(value)) throw new InvalidCommandError('library is not an object')
  const { snapshots, names, origins, deleted, tokens, source } = value
  if (snapshots !== undefined) {
    if (!Array.isArray(snapshots)) throw new InvalidCommandError('library.snapshots is not a list')
    snapshots.forEach((snapshot, at) => {
      checkDefinitionShape(snapshot, `library.snapshots[${at}]`)
      if (!isText((snapshot as Record<string, unknown>).canvasId))
        throw new InvalidCommandError(`library.snapshots[${at}].canvasId is not a string`)
    })
  }
  const attached = new Set((Array.isArray(snapshots) ? (snapshots as SnapshotKey[]) : []).map(snapshotKey))
  if (names !== undefined) {
    if (!Array.isArray(names)) throw new InvalidCommandError('library.names is not a list')
    names.forEach((entry, at) => {
      if (!isRecord(entry) || !isText(entry.ref)) throw new InvalidCommandError(`library.names[${at}] has no ref`)
      if (entry.closure !== undefined) checkKeys(entry.closure, `library.names[${at}].closure`, attached)
      if (
        entry.issue !== undefined &&
        !(isRecord(entry.issue) && isText(entry.issue.code) && isText(entry.issue.message))
      )
        throw new InvalidCommandError(`library.names[${at}].issue is not an issue`)
    })
  }
  if (origins !== undefined) {
    if (!Array.isArray(origins)) throw new InvalidCommandError('library.origins is not a list')
    origins.forEach((entry, at) => {
      if (!isRecord(entry) || !isText(entry.component))
        throw new InvalidCommandError(`library.origins[${at}] names no component`)
      if (entry.closure !== null) checkKeys(entry.closure, `library.origins[${at}].closure`, attached)
    })
  }
  if (deleted !== undefined) {
    checkKeys(deleted, 'library.deleted')
    for (const entry of deleted as Record<string, unknown>[])
      if (
        (entry.deletedAt !== undefined && !Number.isFinite(entry.deletedAt)) ||
        (entry.deletedBy !== undefined && !isText(entry.deletedBy))
      )
        throw new InvalidCommandError('library.deleted has an entry with a bad when or by whom')
  }
  if (tokens !== undefined) {
    if (
      !Array.isArray(tokens) ||
      !tokens.every(
        (entry) =>
          isRecord(entry) &&
          isText(entry.canvasId) &&
          Array.isArray(entry.tokens) &&
          entry.tokens.every((token) => isRecord(token) && isText(token.name) && isText(token.value)),
      )
    )
      throw new InvalidCommandError('library.tokens is not a list of tokens per canvas')
  }
  if (source !== undefined) {
    if (!isRecord(source) || !isText(source.canvasId) || !Array.isArray(source.components))
      throw new InvalidCommandError('library.source is not a canvas with its components')
    source.components.forEach((def, at) => checkDefinitionShape(def, `library.source.components[${at}]`))
  }
}

/** What any command that may take components up says about the libraries: whether its sender
 *  resolved them (`libraryChecked`), and what it attached (`library`). */
export function checkLibraryFields(command: Record<string, unknown>) {
  if (command.libraryChecked !== undefined && typeof command.libraryChecked !== 'boolean')
    throw new InvalidCommandError('libraryChecked is not a boolean')
  if (command.library !== undefined) checkLibraryAttachment(command.library)
}

/** A library command as it arrives, or an `InvalidCommandError` saying what is wrong. */
export function checkLibraryCommand(command: unknown): asserts command is LibraryCommand {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (!isText(command.by)) throw new InvalidCommandError('no writer')
  checkLibraryAttachment(command.library)
  checkCommandIds(command.ids)
  switch (command.type) {
    case 'import-component':
      if (!isText(command.from) || !command.from) throw new InvalidCommandError('from is not a canvas id')
      if (!isText(command.component) || !command.component) throw new InvalidCommandError('component is not a string')
      return
    case 'sync-component':
      if (!isText(command.component) || !command.component) throw new InvalidCommandError('component is not a string')
      return
    case 'sync-library-updates':
      return
    case 'pull-library':
      if (!isText(command.from) || !command.from) throw new InvalidCommandError('from is not a canvas id')
      if (!isText(command.fromName)) throw new InvalidCommandError('fromName is not a string')
      return
    case 'carry-library-tokens':
      if (!Array.isArray(command.components) || !command.components.every(isText))
        throw new InvalidCommandError('components is not a list of ids')
      return
  }
  throw new InvalidCommandError(`unknown type ${String(command.type)}`)
}
