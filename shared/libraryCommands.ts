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
import { InvalidCommandError } from './frameCommands.ts'
import { isRecord } from './isRecord.ts'
import { blankComponent, bumpRevision, type FrameWriteStore, type LibraryAdoption } from './framePipeline.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

export class LibraryAdoptError extends Error {}

export function nestedRefs(template: string): string[] {
  return [...template.matchAll(/component="([^"]+)"/g)].map((match) => match[1]!)
}

export function snapshotMatches(snapshot: Pick<LibraryComponent, 'id' | 'name'>, ref: string): boolean {
  return snapshot.id === ref || snapshot.name.toLowerCase() === ref.trim().toLowerCase()
}

function freeLibraryName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) return name
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' (library)' : ` (library ${n})`
    const candidate = `${name.slice(0, MAX_COMPONENT_NAME - suffix.length).trimEnd()}${suffix}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}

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
    /* A linked revision follows the publication number. */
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
 * Adopt dependencies first. Existing links stay on their current publication until an explicit pull. Refuse
 * collisions with local IDs before saving anything.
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

function relinked(def: ComponentDef, snapshot: LibraryComponent, by: string, now: number): ComponentDef {
  const bumped = bumpRevision(def, by, now)
  const next: ComponentDef = {
    ...bumped,
    /* Keep instance revision markers aligned with the publication. */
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

/** A closure lists dependencies first. Ambiguity produces an issue. No matching publication returns undefined. */
export type NameResolution = { closure: readonly LibraryComponent[] } | { issue: ComponentIssue } | undefined

/** Report an ID collision or exhausted capacity as an unresolved component in the frame. */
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

/** Match by name so an existing canvas token takes precedence over a library token. */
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

/** Preserve the requested order when resolving conflicting token names. */
export function carriedFor(defs: readonly ComponentDef[], ids: readonly string[]): ComponentDef[] {
  return ids.flatMap((id) => defs.find((def) => def.id === id) ?? [])
}

/** Create dependencies before their aliases or validation will reject them. */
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

export function libraryTokenInputs(missing: readonly DesignToken[]) {
  return aliasesLast(missing).map(({ name, type, value, themes, description }) => ({
    name,
    type,
    value,
    ...(themes ? { themes } : {}),
    ...(description ? { description } : {}),
  }))
}

export interface SnapshotKey {
  canvasId: string
  id: string
}

/**
 * The server resolves access and attaches immutable publications. The writer must still check local names, IDs
 * and capacity inside the transaction.
 */
export interface LibraryAttachment {
  snapshots?: LibraryComponent[]
  /**
   * Missing entries require another server lookup. A listed name without a closure or issue has no accessible
   * publication.
   */
  names?: { ref: string; closure?: SnapshotKey[]; issue?: ComponentIssue }[]
  /** Null marks a component no longer published to this canvas. */
  origins?: { component: string; closure: SnapshotKey[] | null }[]
  /** snapshots whose library has deleted the component since (published as what another is
   *  built from) */
  deleted?: (SnapshotKey & { deletedAt?: number; deletedBy?: string })[]
  tokens?: { canvasId: string; tokens: DesignToken[] }[]
  /** The server authorizes the copy and prepares stylesheets for the destination. */
  source?: { canvasId: string; components: ComponentDef[] }
}

export const snapshotKey = ({ canvasId, id }: SnapshotKey) => `${canvasId}\u0000${id}`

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

/** What `pullLinked` reports of the frames that follow: a following frame keeps its sign-off. */
export interface FollowingFrame {
  id: string
  name: string
  approvalLost: boolean
}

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
 * Pull the whole dependency tree because nested publications can change independently. In quiet mode the caller
 * logs activity.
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
    /* Check capacity before changing any linked definition. */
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
        /* Locally deleted components remain frozen even when a parent updates. */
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
      changed: changed.map((entry) => entry.name),
      frames,
    }
  })
}

export function waitingUpdates(
  defs: readonly ComponentDef[],
  originOf: (def: ComponentDef) => Pick<LibraryComponent, 'rev'> | undefined,
): ComponentDef[] {
  return activeComponents(defs).filter((def) => {
    const origin = def.source?.library ? originOf(def) : undefined
    return !!origin && !!def.source && origin.rev > def.source.rev
  })
}

/** A refusal preserves earlier pulls. Other failures roll back the canvas transaction. */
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

export interface CopySource {
  canvasId: string
  /** a definition there by id or name, deleted ones too (as the engine resolves one there) */
  find(ref: string): ComponentDef | undefined
  /** its stylesheet as this canvas takes it (the source's library fonts carried) */
  css(def: ComponentDef): string
}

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

/**
 * Copied canvases share IDs. Check the entire tree first to avoid overwriting unrelated local mains and
 * instances.
 */
function refuseSiblings(store: ComponentCommandStore, source: CopySource, origin: ComponentDef) {
  const local = store.components()
  for (const def of reachableFrom(origin, (ref) => source.find(ref))) {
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

/** Copy dependencies with their source links so later syncs can follow them. */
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
    /* Keep deleted dependencies frozen without a main so their parents can still render. */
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

/** Reject conflicting IDs before importing any dependencies. */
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

export type LibraryOutcome =
  | { type: 'import-component'; component: ComponentDef }
  | { type: 'sync-component'; component: ComponentDef; updated: boolean }
  | { type: 'sync-library-updates'; waiting: number; updated: ComponentDef[] }
  | { type: 'pull-library'; updated: string[]; frames: Map<string, boolean>; refusal?: string }
  | { type: 'carry-library-tokens'; adopted: ComponentDef[] }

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

/**
 * The store handles tokens brought in by pulls and imports. The explicit carry command identifies which
 * definitions need tokens.
 */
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

/** A completed lookup can yield no publications. Distinguish that from a lookup still needed. */
export function checkLibraryFields(command: Record<string, unknown>) {
  if (command.libraryChecked !== undefined && typeof command.libraryChecked !== 'boolean')
    throw new InvalidCommandError('libraryChecked is not a boolean')
  if (command.library !== undefined) checkLibraryAttachment(command.library)
}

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
