import {
  DEFAULT_FRAME_STATUSES,
  findFrameStatus,
  frameStatusOf,
  isReopened,
  isSignOff,
  statusRecord,
  type FrameStatus,
} from './frameStatuses.ts'
import type { ComponentDef, ComponentIssue } from './components.ts'
import { hostParsers } from './componentEngine.ts'
import { HostFault, isDeleted, releasedMain } from './components.ts'
import { isElementId } from './elementId.ts'
import {
  MAX_ELEMENT_SELECTOR_CHARS,
  MAX_STAMPS_PER_WRITE,
  stampAll,
  stampElementId,
  type StampOutcome,
} from './elementIds.ts'
import {
  applyWrite,
  checkCommandObject,
  fieldsAfter,
  InvalidCommandError,
  isRecord,
  type FrameCommandStore,
  type FrameFields,
} from './frameCommands.ts'
import {
  annotationVersion,
  checkFrameMetaPatch,
  isDesignChange,
  type FrameMetaPatch,
  type FrameMetaRefusal,
} from './frameFields.ts'
import { restingHtml } from './frameRest.ts'
import { MAX_STACK_WRITES, stackOf, type StackWrite } from './frameStack.ts'
import { namesFrame, opensFrame, remapFrameTargets } from './prototype.ts'

/**
 * The frame commands of the canvas write entry (server/canvas/canvasWrites.ts) beyond writing a
 * frame's HTML: its metadata (`frame-meta`), places in the stack (`restack-frames`), sign-off
 * (`set-approval`, `agent-approval`), deletion (`delete-frame`), a recorded version put back
 * (`restore-version`), element ids stamped in (`stamp-element-id`, `stamp-element-ids`) and the
 * frames of a page copied onto a new page (`copy-frames`), as one host that keeps a canvas runs
 * them over a store. A canvas actor runs them here
 * (actors/actorCommandStore.ts), today only as dry runs (`CanvasActor.dryRun`,
 * .context/plans/actor-owns-writes.md step 3). shared/frameCommands.ts holds the HTML commands
 * and the write every command that writes a frame's fields goes through (`fieldsAfter`,
 * `applyWrite`).
 *
 * The server's local host runs its actions (server/canvas/actions.ts), which call the same rules:
 * the metadata patch checked (`checkFrameMetaPatch`), the sign-off made (`statusRecord`), a main
 * released from a deleted frame (`releasedMain`), element ids stamped (shared/elementIds.ts).
 * What only the server knows travels in the command: whether an agent is streaming into the
 * frame (`streaming`), the version to restore, read from Postgres, where versions stay
 * (`version`, as stored), and the element ids a stamp writes, which the server mints so every
 * host given the command writes the same ones (`elementId`, `ids`: a host mints its own only
 * where none are given, which the server never does). Whether an agent wrote the design a
 * restore replaces (`replacedByAgent`) is the server's in-memory knowledge of who wrote what,
 * and stays there; what the restore replaced (`replaced`) is answered here. The parity tests (tests/actorFrameMetaCommands.test.ts) hold the
 * sequencing here against the server's actions.
 */

/** The commands, as a host that keeps the canvas takes them. `by` is the writer's name. */
export type FrameMetaCommand =
  | { type: 'frame-meta'; frameId: string; patch: FrameMetaPatch; by: string }
  | { type: 'restack-frames'; frames: StackWrite[]; by: string }
  /** a person's sign-off (`ready`) or its withdrawal; `by` is the name it is written under */
  | {
      type: 'set-approval'
      frameId: string
      ready: boolean
      statuses?: FrameStatus[]
      targetId?: string
      user: { id: string; name: string }
      by: string
      ifUpdatedAt?: number
    }
  /** an agent's sign-off for the person it works for: `by` is the agent's name */
  | {
      type: 'agent-approval'
      frameId: string
      status: 'ready_for_dev' | 'draft'
      statuses?: FrameStatus[]
      targetId?: string
      user: { id: string; name: string }
      by: string
      /** an agent is streaming into the frame, or playing a write back (the server's to know) */
      streaming: boolean
    }
  | { type: 'delete-frame'; frameId: string; by: string; ifUpdatedAt?: number }
  /** the version's HTML as it is stored (instances as references) and its size */
  | { type: 'restore-version'; frameId: string; version: RestoredVersion; by: string }
  | {
      type: 'stamp-element-id'
      frameId: string
      selector: string
      by: string
      like?: string
      streaming: boolean
      elementId?: string
    }
  /** at most `MAX_STAMPS_PER_WRITE` selectors, `ids` one per selector */
  | { type: 'stamp-element-ids'; frameId: string; selectors: string[]; streaming: boolean; ids?: string[] }
  /** a page's frames copied onto `pageId`, a page the server adds to its list once this has
   *  landed (the page list is the server's): each `from` as it is stored, under the id `to`,
   *  which the server minted. At most `MAX_COPIED_FRAMES` */
  | { type: 'copy-frames'; copies: FrameCopy[]; pageId: string; by: string }

/** One frame of a page copy: the frame copied, and the id its copy is made under. */
type FrameCopy = { from: string; to: string }

/** How many frames one `copy-frames` copies: far past any page there is, and a bound all the same. */
const MAX_COPIED_FRAMES = 5_000

/** A recorded version of a frame as the server reads it from design history. */
type RestoredVersion = { html: string; width: number; height: number }

type FrameMetaCommandType = FrameMetaCommand['type']

const TYPES: readonly string[] = [
  'frame-meta',
  'restack-frames',
  'set-approval',
  'agent-approval',
  'delete-frame',
  'restore-version',
  'stamp-element-id',
  'stamp-element-ids',
  'copy-frames',
] satisfies FrameMetaCommandType[]

/** Is this one of these commands (by its type alone)? */
export function isFrameMetaCommand(command: { type?: unknown }): boolean {
  return TYPES.includes(command.type as string)
}

/** What these commands read and write of one canvas beyond what the HTML commands do. */
export interface FrameMetaCommandStore extends FrameCommandStore {
  /** remove a frame */
  deleteFrame(frameId: string): void
  /** the canvas's frame ids, back to front (shared/frameStack.ts `byStack`) */
  stackedFrameIds(): readonly string[]
  /** a stored document (a recorded version) rendered from the canvas's definitions as a
   *  reader is shown it, a reference that cannot be rendered a placeholder; going over the
   *  parse budget refuses the command */
  wakeHtml(stored: string): string
  /** a frame's HTML exactly as it is stored (instances as references), unread: what a copy of
   *  the frame is stored as */
  storedHtml(frameId: string): string | undefined
}

/** What a command did, or why it did nothing. */
export type FrameMetaOutcome =
  | {
      ok: true
      /** the frames it wrote, as it left them; when it wrote nothing (`wrote: false`), the
       *  frame it names as it stands. None for a deletion */
      frames: FrameFields[]
      wrote: boolean
      /** the HTML it wrote (a restore, a stamp): as memory holds it, and as it is stored */
      html?: { html: string; stored: string }
      /** the frame it deleted */
      deleted?: FrameFields
      /** what the restored document's write had to say about its components */
      issues: ComponentIssue[]
      changed: ComponentDef[]
      moved: ComponentDef[]
      /** `stamp-element-id`: the element's id */
      elementId?: string
      /** `stamp-element-ids`: each selector's outcome, in order */
      stamps?: StampOutcome[]
      /** `restore-version`: the frame's HTML and size the restore replaced (or would have) */
      replaced?: { html: string; width: number; height: number }
    }
  /** no such frame (for a restack, any one of them) */
  | { ok: false; missing: true }
  /** the frame has moved past the command's `ifUpdatedAt` */
  | { ok: false; conflict: FrameFields }
  /** the metadata patch is refused (shared/frameFields.ts `checkFrameMetaPatch`) */
  | { ok: false; refusal: FrameMetaRefusal }
  /** an agent is streaming into the frame */
  | { ok: false; streaming: true }
  /** the selector names no element in the frame's HTML, or not the one `like` describes */
  | { ok: false; unresolved: true }
  /** a copy's id is already a frame's: an id is never minted twice */
  | { ok: false; exists: true }

const nothing = { issues: [], changed: [], moved: [] }

/** Run one of these commands over a store, in the order the server's local host runs it.
 *  `now` is when it runs. Nothing is rolled back here: whoever runs it runs it in a
 *  transaction. The command is checked first (`checkFrameMetaCommand`). */
export function runFrameMetaCommand(
  store: FrameMetaCommandStore,
  command: FrameMetaCommand,
  now: () => number = Date.now,
): FrameMetaOutcome {
  checkFrameMetaCommand(command)
  switch (command.type) {
    case 'frame-meta':
      return frameMeta(store, command, now)
    case 'restack-frames':
      return restack(store, command, now)
    case 'set-approval':
      return setApproval(store, command, now)
    case 'agent-approval':
      return agentApproval(store, command, now)
    case 'delete-frame':
      return deleteFrame(store, command, now)
    case 'restore-version':
      return restoreVersion(store, command, now)
    case 'stamp-element-id':
      return stampOne(store, command)
    case 'stamp-element-ids':
      return stampMany(store, command)
    case 'copy-frames':
      return copyFrames(store, command, now)
  }
}

type Of<T extends FrameMetaCommandType> = Extract<FrameMetaCommand, { type: T }>

/** pageTools.updateFrameMeta, then actions.updateFrame without HTML. */
function frameMeta(store: FrameMetaCommandStore, command: Of<'frame-meta'>, now: () => number): FrameMetaOutcome {
  const checked = checkFrameMetaPatch(command.patch, store.pages())
  if ('refusal' in checked) return { ok: false, refusal: checked.refusal }
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  const { patch } = checked
  const next = fieldsAfter(store, before, patch, command.by, now, isDesignChange(patch, { ...before, html: '' }))
  store.updateFrame(next)
  return { ok: true, frames: [next], wrote: true, ...nothing }
}

/** actions.restackFrames: every frame checked before any is written. */
function restack(store: FrameMetaCommandStore, command: Of<'restack-frames'>, now: () => number): FrameMetaOutcome {
  const held = new Map<string, FrameFields>()
  for (const write of command.frames) {
    const frame = held.get(write.id) ?? store.frame(write.id)
    if (!frame) return { ok: false, missing: true }
    held.set(write.id, frame)
  }
  const frames = command.frames.map((write) => {
    /* the frame as the write before this one left it, when one place names it twice */
    const before = held.get(write.id) as FrameFields
    const next = fieldsAfter(store, before, { z: write.z }, command.by, now, false)
    store.updateFrame(next)
    held.set(write.id, next)
    return next
  })
  return { ok: true, frames, wrote: frames.length > 0, ...nothing }
}

/** The version check the entry makes before a command with `ifUpdatedAt` runs
 *  (server/canvas/canvasWrites.ts `checkCommand`), then the frame. */
function current(
  store: FrameMetaCommandStore,
  frameId: string,
  ifUpdatedAt: number | undefined,
): FrameFields | Exclude<FrameMetaOutcome, { ok: true }> {
  const before = store.frame(frameId)
  if (!before) return { ok: false, missing: true }
  if (ifUpdatedAt !== undefined && before.updatedAt !== ifUpdatedAt) return { ok: false, conflict: before }
  return before
}

/** actions.setFrameApproval: a sign-off already given stands as it is. */
function approve(
  store: FrameMetaCommandStore,
  before: FrameFields,
  command: Of<'set-approval'> | Of<'agent-approval'>,
  user: { id: string; name: string },
  by: string,
  via: string | undefined,
  now: () => number,
): FrameMetaOutcome {
  const statuses = command.statuses ?? DEFAULT_FRAME_STATUSES
  const ready = command.type === 'set-approval' ? command.ready : command.status === 'ready_for_dev'
  const target = command.targetId
    ? statuses.find((s) => s.id === command.targetId)
    : findFrameStatus(statuses, ready ? 'approved' : 'draft')
  if (!target) throw new InvalidCommandError('unknown frame status')
  if (command.type === 'agent-approval' && command.streaming && isSignOff(target.category))
    return { ok: false, streaming: true }
  if (frameStatusOf(before.approval, statuses).id === target.id && !isReopened(before.approval))
    return { ok: true, frames: [before], wrote: false, ...nothing }
  const approval = statusRecord(target, statuses, {
    user,
    agentName: via,
    at: Math.max(now(), before.updatedAt + 1),
    frameUpdatedAt: before.updatedAt,
  })
  const next = fieldsAfter(store, before, { approval }, by, now, false)
  store.updateFrame(next)
  return { ok: true, frames: [next], wrote: true, ...nothing }
}

function setApproval(store: FrameMetaCommandStore, command: Of<'set-approval'>, now: () => number): FrameMetaOutcome {
  const before = current(store, command.frameId, command.ifUpdatedAt)
  if ('ok' in before) return before
  return approve(store, before, command, command.user, command.by, undefined, now)
}

/** actions.agentSetFrameApproval: not while the design is still streaming in. */
function agentApproval(
  store: FrameMetaCommandStore,
  command: Of<'agent-approval'>,
  now: () => number,
): FrameMetaOutcome {
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  return approve(store, before, command, command.user, command.by, command.by, now)
}

/** actions.deleteFrame: the frame goes, and a component whose main was in it moves its main to
 *  another frame carrying the marker, or to none (actions.releaseMains). */
function deleteFrame(store: FrameMetaCommandStore, command: Of<'delete-frame'>, now: () => number): FrameMetaOutcome {
  const before = current(store, command.frameId, command.ifUpdatedAt)
  if ('ok' in before) return before
  store.deleteFrame(before.id)
  const left = store.stackedFrameIds()
  for (const def of [...store.components()]) {
    if (def.mainFrameId !== before.id) continue
    const elsewhere = left.find((frameId) => store.frameHoldsMain(frameId, def.id))
    store.saveComponent(releasedMain(def, elsewhere ?? null, now(), command.by))
  }
  return { ok: true, frames: [], wrote: true, deleted: before, ...nothing }
}

/** actions.restoreFrameVersion: the version rendered from the components as they are now and
 *  written as any document is (its HTML and size; name and place stay). Putting back what the
 *  frame already is writes nothing. */
function restoreVersion(
  store: FrameMetaCommandStore,
  command: Of<'restore-version'>,
  now: () => number,
): FrameMetaOutcome {
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  const { version } = command
  const html = store.wakeHtml(version.html)
  const replaced = { html: store.readHtml(before.id) ?? '', width: before.width, height: before.height }
  if (replaced.html === html && before.width === version.width && before.height === version.height)
    return { ok: true, frames: [before], wrote: false, replaced, ...nothing }
  const patch = { html, width: version.width, height: version.height }
  const written = applyWrite(store, before, patch, command.by, now, { repair: false, closing: 'before' })
  if (!written.ok) return { ok: false, missing: true }
  const { html: kept, ...frame } = written.frame
  const { issues, changed, moved } = written
  return {
    ok: true,
    frames: [frame],
    wrote: true,
    html: { html: kept, stored: written.stored! },
    replaced,
    issues,
    changed,
    moved,
  }
}

/** An element id stamped into the frame's HTML as memory holds it: an annotation, so sign-off
 *  stands, the writer stays and the version moves a step (store.updateFrame's `annotation`,
 *  `annotationVersion`). Stored at rest as the server's persist path stores a row (`atRest`):
 *  when making the references fails (the parse budget included), the rendered HTML is stored,
 *  which a read always takes; only the storage failing refuses. */
function annotate(
  store: FrameMetaCommandStore,
  before: FrameFields,
  html: string,
): { frame: FrameFields; html: { html: string; stored: string } } {
  const next = { ...before, updatedAt: annotationVersion(before.updatedAt) }
  const stored = store.compactFrames ? atRest(html, store.components()) : html
  store.updateFrame(next, { html, stored })
  return { frame: next, html: { html, stored } }
}

function atRest(html: string, defs: readonly ComponentDef[]): string {
  try {
    return restingHtml(html, defs)
  } catch (error) {
    if (error instanceof HostFault) throw error
    return html
  }
}

/* A stamp parses through the engine's host parsers (`hostParsers`), so in an actor it is
   charged to the command's parse budget, as every other parse of the command is. */

/** The frame's HTML a stamp is made into: rendered whole, as the server's memory holds it. One
 *  that cannot be rendered whole refuses the command (`UnrenderableFrameError`): a stamp is
 *  never made into placeholders, which would then be stored. */
function stampable(store: FrameMetaCommandStore, frameId: string): string {
  return store.frameHtml(frameId) ?? ''
}

/** actions.ensureElementId: the id the element carries, else one stamped in. */
function stampOne(store: FrameMetaCommandStore, command: Of<'stamp-element-id'>): FrameMetaOutcome {
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  if (command.streaming) return { ok: false, streaming: true }
  const html = stampable(store, before.id)
  const selector = command.selector.slice(0, MAX_ELEMENT_SELECTOR_CHARS)
  const stamped = stampElementId(html, selector, { like: command.like, id: command.elementId, parsers: hostParsers })
  if (!stamped) return { ok: false, unresolved: true }
  if (stamped.html === html) return { ok: true, frames: [before], wrote: false, elementId: stamped.id, ...nothing }
  const written = annotate(store, before, stamped.html)
  return { ok: true, frames: [written.frame], wrote: true, html: written.html, elementId: stamped.id, ...nothing }
}

/** actions.stampElementIds: every selector stamped, then one annotation write. */
function stampMany(store: FrameMetaCommandStore, command: Of<'stamp-element-ids'>): FrameMetaOutcome {
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  if (command.streaming) return { ok: false, streaming: true }
  const html = stampable(store, before.id)
  const { html: stamped, stamps } = stampAll(html, command.selectors, command.ids, hostParsers)
  if (stamped === html) return { ok: true, frames: [before], wrote: false, stamps, ...nothing }
  const written = annotate(store, before, stamped)
  return { ok: true, frames: [written.frame], wrote: true, html: written.html, stamps, ...nothing }
}

/** store.copyPage, the frames' half: every frame named copied as it is stored onto the new page,
 *  under its new id, links between the copied frames following the copies
 *  (`remapFrameTargets`), not signed off, at the place in the stack its source has, made now by
 *  whoever copies. Every frame is checked before any is written: one that is gone (deleted since
 *  the server listed the page) or an id already taken refuses the whole copy. A copy holds its
 *  source's markup, a main's marker included, as a copy made by the server does; most are not
 *  parsed (`copiedHtml`). */
function copyFrames(store: FrameMetaCommandStore, command: Of<'copy-frames'>, now: () => number): FrameMetaOutcome {
  const ids = new Map(command.copies.map((copy) => [copy.from, copy.to]))
  const sources: { fields: FrameFields; stored: string }[] = []
  for (const { from, to } of command.copies) {
    const fields = store.frame(from)
    const stored = store.storedHtml(from)
    if (!fields || stored === undefined) return { ok: false, missing: true }
    if (store.frame(to)) return { ok: false, exists: true }
    sources.push({ fields, stored })
  }
  const at = now()
  /* the components whose own markup opens a copied frame: an instance of one takes the link
     from its template, which its stored reference does not spell out */
  const linking = store
    .components()
    .filter((def) => !isDeleted(def) && opensFrame(def, ids))
    .map((def) => def.id)
  const frames = sources.map(({ fields, stored }) => {
    const { approval: _approval, ...kept } = fields
    const copy: FrameFields = {
      ...kept,
      id: ids.get(fields.id)!,
      pageId: command.pageId,
      z: stackOf(fields),
      createdAt: at,
      updatedAt: at,
      updatedBy: command.by,
    }
    const html = copiedHtml(store, stored, ids, linking)
    store.insertFrame(copy, { html, stored: html })
    return copy
  })
  return { ok: true, frames, wrote: frames.length > 0, ...nothing }
}

/**
 * A copied frame's HTML as it is stored, its links to copied frames pointed at the copies, as
 * the server's copy leaves it (which remaps the frame as memory holds it, instances written
 * out). Stored, an instance is a reference, and a link it shows may be written nowhere in the
 * frame: its component's template has it, or a prop, an override or a slot of the reference
 * does, in a form the remap does not read. So a frame holding a reference is rendered, remapped
 * and put at rest again (the changed links kept by the instance, the shared template as it was)
 * when it holds a reference to a component that links to a copied frame (`linking`: the id is
 * looked for as text, so a component nested in another's template is found by its own template
 * when it is used) or still names a copied frame once its own attributes are remapped. Every
 * other frame, which is most, is remapped as text and never parsed. The round is on the
 * command's parse budget: a page whose linked instances need more than one command may parse is
 * refused whole (`ParseBudgetError`), nothing copied.
 */
function copiedHtml(
  store: FrameMetaCommandStore,
  stored: string,
  ids: ReadonlyMap<string, string>,
  linking: readonly string[],
): string {
  const plain = remapFrameTargets(stored, ids)
  if (!stored.includes('<doop-use')) return plain
  const viaInstance =
    (linking.length > 0 && store.components().some((def) => !isDeleted(def) && stored.includes(def.id))) ||
    namesFrame(plain, ids)
  if (!viaInstance) return plain
  const rendered = store.wakeHtml(stored)
  const remapped = remapFrameTargets(rendered, ids)
  /* nothing it shows opens a copied frame after all: it stays as stored */
  if (remapped === rendered) return plain
  return store.compactFrames ? atRest(remapped, store.components()) : remapped
}

/* ------------------------------------------------------------------ */
/* A command's shape, checked where it arrives                         */
/* ------------------------------------------------------------------ */

/* the commands that are refused while an agent streams into their frame */
const STREAMED: readonly unknown[] = ['agent-approval', 'stamp-element-id', 'stamp-element-ids']

const META_FIELDS = {
  name: 'string',
  pageId: 'string',
  x: 'number',
  y: 'number',
  width: 'number',
  height: 'number',
  locked: 'boolean',
  rotation: 'number',
} as const

function text(value: unknown, what: string, empty = false) {
  if (typeof value !== 'string' || (!empty && !value)) throw new InvalidCommandError(`${what} is not a string`)
}

function finite(value: unknown, what: string) {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new InvalidCommandError(`${what} is not a finite number`)
}

function user(value: unknown) {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string')
    throw new InvalidCommandError('user is not { id, name }')
}

/** One of these commands as it arrives (over the network, as JSON): of its shape, or an
 *  `InvalidCommandError` saying what is wrong, before anything is read or written. A turn that
 *  is a number but not a finite one is the command's refusal (`badRotation`), as the server
 *  answers it, not a malformed command. */
export function checkFrameMetaCommand(command: unknown): asserts command is FrameMetaCommand {
  checkCommandObject(command)
  if (!isFrameMetaCommand(command)) throw new InvalidCommandError(`unknown type ${String(command.type)}`)
  if (command.type === 'restack-frames') {
    const { frames } = command
    if (!Array.isArray(frames) || frames.length > MAX_STACK_WRITES)
      throw new InvalidCommandError(`frames is not a list of at most ${MAX_STACK_WRITES} places`)
    for (const write of frames as unknown[]) {
      if (!isRecord(write)) throw new InvalidCommandError('a place is not { id, z }')
      text(write.id, 'a place’s id')
      finite(write.z, 'a place’s z')
    }
  } else if (command.type === 'copy-frames') checkCopies(command.copies)
  else text(command.frameId, 'frameId')
  if (command.type !== 'stamp-element-ids') text(command.by, 'by', true)
  if (command.ifUpdatedAt !== undefined) finite(command.ifUpdatedAt, 'ifUpdatedAt')
  if (STREAMED.includes(command.type) && typeof command.streaming !== 'boolean')
    throw new InvalidCommandError('streaming is not a boolean')
  switch (command.type) {
    case 'frame-meta': {
      if (!isRecord(command.patch)) throw new InvalidCommandError('frame-meta has no patch')
      for (const [key, value] of Object.entries(command.patch)) {
        const kind = META_FIELDS[key as keyof typeof META_FIELDS] as string | undefined
        if (!kind) throw new InvalidCommandError(`patch has no field ${key}`)
        if (value !== undefined && typeof value !== kind) throw new InvalidCommandError(`patch.${key} is not a ${kind}`)
        if (kind === 'number' && key !== 'rotation' && value !== undefined) finite(value, `patch.${key}`)
      }
      return
    }
    case 'set-approval':
      if (typeof command.ready !== 'boolean') throw new InvalidCommandError('ready is not a boolean')
      return user(command.user)
    case 'agent-approval':
      if (command.status !== 'ready_for_dev' && command.status !== 'draft')
        throw new InvalidCommandError('status is not ready_for_dev or draft')
      return user(command.user)
    case 'restore-version': {
      const { version } = command
      if (!isRecord(version)) throw new InvalidCommandError('restore-version has no version')
      text(version.html, 'version.html', true)
      finite(version.width, 'version.width')
      finite(version.height, 'version.height')
      return
    }
    case 'stamp-element-id':
      text(command.selector, 'selector', true)
      if (command.like !== undefined) text(command.like, 'like', true)
      if (command.elementId !== undefined && !isElementId(command.elementId))
        throw new InvalidCommandError('elementId is not an element id')
      return
    case 'stamp-element-ids': {
      const { selectors, ids } = command
      if (
        !Array.isArray(selectors) ||
        selectors.length > MAX_STAMPS_PER_WRITE ||
        !selectors.every((selector) => typeof selector === 'string' && selector.length <= MAX_ELEMENT_SELECTOR_CHARS)
      )
        throw new InvalidCommandError(
          `selectors is not a list of at most ${MAX_STAMPS_PER_WRITE} selectors of at most ${MAX_ELEMENT_SELECTOR_CHARS} characters`,
        )
      if (ids !== undefined && (!Array.isArray(ids) || ids.length !== selectors.length || !ids.every(isElementId)))
        throw new InvalidCommandError('ids is not one element id per selector')
      return
    }
    case 'copy-frames':
      return text(command.pageId, 'pageId')
  }
}

/** A page copy's frames: each named once, each copy under an id of its own that is no source's. */
function checkCopies(copies: unknown) {
  if (!Array.isArray(copies) || copies.length > MAX_COPIED_FRAMES)
    throw new InvalidCommandError(`copies is not a list of at most ${MAX_COPIED_FRAMES} frames`)
  const from = new Set<unknown>()
  const to = new Set<unknown>()
  for (const copy of copies as unknown[]) {
    if (!isRecord(copy)) throw new InvalidCommandError('a copy is not { from, to }')
    text(copy.from, 'a copy’s from')
    text(copy.to, 'a copy’s to')
    from.add(copy.from)
    to.add(copy.to)
  }
  if (from.size !== copies.length || to.size !== copies.length)
    throw new InvalidCommandError('copies names a frame twice')
  for (const id of to) if (from.has(id)) throw new InvalidCommandError('a copy’s id is a copied frame’s')
}
