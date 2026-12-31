import {
  DEFAULT_FRAME_STATUSES,
  findFrameStatus,
  frameStatusOf,
  isApproved,
  isReopened,
  isSignOff,
  statusRecord,
  type FrameStatus,
} from './frameStatuses.ts'
import type { ComponentDef, ComponentIssue } from './components.ts'
import { HostFault, isDeleted, releasedMain } from './components.ts'
import { isElementId } from './elementId.ts'
import { MAX_ELEMENT_SELECTOR_CHARS, MAX_STAMPS_PER_WRITE, type StampOutcome, type StampRequest } from './elementIds.ts'
import {
  applyWrite,
  checkCommandObject,
  InvalidCommandError,
  type ElementRefusal,
  type FrameCommandOutcome,
  type FrameCommandStore,
  type FrameFields,
} from './frameCommands.ts'
import { isRecord } from './isRecord.ts'
import {
  annotatedFields,
  checkFrameMetaPatch,
  fieldsAfter,
  isDesignChange,
  type FrameMetaPatch,
  type FrameMetaRefusal,
} from './frameFields.ts'
import type { InlineData } from './inlineData.ts'
import { restingHtml } from './frameRest.ts'
import { framesForMove, validSectionMoves, type SectionFrameMove } from './sectionMoves.ts'
import { MAX_STACK_WRITES, stackOf, type StackWrite } from './frameStack.ts'
import { namesFrame, opensFrame, remapFrameTargets } from './prototype.ts'

export type FrameMetaCommand =
  | { type: 'frame-meta'; frameId: string; patch: FrameMetaPatch; by: string }
  | { type: 'move-frames'; pageId: string; frames: SectionFrameMove[]; sections?: string; by: string }
  | { type: 'restack-frames'; frames: StackWrite[]; by: string }
  /** a person's status for a frame, `targetId` among `statuses`; without one, a sign-off
   *  (`ready`) or its withdrawal. `by` is the name it is written under */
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
      ifUpdatedAt?: number
    }
  | { type: 'stamp-element-ids'; frameId: string; selectors: string[]; streaming: boolean; ids?: string[] }
  /** The server adds the destination page after the frames commit. */
  | { type: 'copy-frames'; copies: FrameCopy[]; pageId: string; fromPageId?: string; by: string }

type FrameCopy = { from: string; to: string }

const MAX_COPIED_FRAMES = 5_000

type RestoredVersion = { html: string; width: number; height: number }

type FrameMetaCommandType = FrameMetaCommand['type']

const TYPES: readonly string[] = [
  'frame-meta',
  'move-frames',
  'restack-frames',
  'set-approval',
  'agent-approval',
  'delete-frame',
  'restore-version',
  'stamp-element-id',
  'stamp-element-ids',
  'copy-frames',
] satisfies FrameMetaCommandType[]

export function isFrameMetaCommand(command: { type?: unknown }): boolean {
  return TYPES.includes(command.type as string)
}

export type FrameDetailsCommand = Exclude<FrameMetaCommand, { type: 'restore-version' | 'copy-frames' }>

/** Most metadata writes need no HTML. Stamping IDs requires a complete render. */
export interface FrameDetailsStore extends Pick<
  FrameCommandStore,
  | 'canvasId'
  | 'frame'
  | 'pages'
  | 'pageFrames'
  | 'updateFrame'
  | 'components'
  | 'saveComponent'
  | 'frameHoldsMain'
  | 'compactFrames'
> {
  deleteFrame(frameId: string): void
  /** the canvas's frame ids, back to front (shared/frameStack.ts `byStack`) */
  stackedFrameIds(): readonly string[]
  /** Never persist placeholders when stamping a partially rendered frame. */
  stampElement(frameId: string, request: StampRequest): { id: string; html?: string } | undefined
  stampElements(
    frameId: string,
    selectors: readonly string[],
    ids?: readonly string[],
  ): { html?: string; stamps: StampOutcome[] }
}

export interface FrameMetaCommandStore extends FrameCommandStore, FrameDetailsStore {
  /** Resolve historical references against current definitions. */
  wakeHtml(stored: string): string
  /** Copies start from stored HTML with references intact. */
  storedHtml(frameId: string): string | undefined
}

export type FrameMetaOutcome =
  | {
      ok: true
      /** A no-op returns the current frame. A deletion returns none here. */
      frames: FrameFields[]
      wrote: boolean
      html?: { html: string; stored: string }
      deleted?: FrameFields
      issues: ComponentIssue[]
      changed: ComponentDef[]
      moved: ComponentDef[]
      elementId?: string
      /** `stamp-element-ids`: each selector's outcome, in order */
      stamps?: StampOutcome[]
      /** `restore-version`: the frame's HTML and size the restore replaced (or would have) */
      replaced?: { html: string; width: number; height: number }
    }
  | { ok: false; missing: true }
  | { ok: false; conflict: FrameFields }
  | { ok: false; refusal: FrameMetaRefusal }
  | { ok: false; streaming: true }
  /** the selector names no element in the frame's HTML, or not the one `like` describes */
  | { ok: false; unresolved: true }
  | { ok: false; exists: true }

type FrameCommandRefusal =
  | { kind: 'missing' }
  | { kind: 'exists' }
  | { kind: 'conflict'; updatedAt: number }
  | { kind: 'inline'; found: InlineData[] }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'not_found'; excerpt?: string }
  | { kind: 'supplied' }
  | { kind: 'element'; left: ElementRefusal }
  | { kind: 'streaming' }
  | { kind: 'unresolved' }
  | FrameMetaRefusal

export function refusalOf(outcome: Exclude<FrameCommandOutcome | FrameMetaOutcome, { ok: true }>): FrameCommandRefusal {
  if ('refusal' in outcome) return outcome.refusal
  if ('conflict' in outcome) return { kind: 'conflict', updatedAt: outcome.conflict.updatedAt }
  if ('inline' in outcome) return { kind: 'inline', found: outcome.inline.map(({ mime, bytes }) => ({ mime, bytes })) }
  if ('streaming' in outcome) return { kind: 'streaming' }
  if ('unresolved' in outcome) return { kind: 'unresolved' }
  if ('exists' in outcome) return { kind: 'exists' }
  if ('missing' in outcome) return { kind: 'missing' }
  if ('element' in outcome) return { kind: 'element', left: outcome.element }
  const { problem } = outcome
  if (problem.problem === 'not_found' && problem.excerpt) return { kind: 'not_found', excerpt: problem.excerpt }
  return problem.problem === 'ambiguous' ? { kind: 'ambiguous', count: problem.count } : { kind: problem.problem }
}

const nothing = { issues: [], changed: [], moved: [] }

/** The caller owns rollback. */
export function runFrameMetaCommand(
  store: FrameMetaCommandStore,
  command: FrameMetaCommand,
  now: () => number = Date.now,
): FrameMetaOutcome {
  if (command.type !== 'restore-version' && command.type !== 'copy-frames')
    return runFrameDetailsCommand(store, command, now)
  checkFrameMetaCommand(command)
  return command.type === 'restore-version' ? restoreVersion(store, command, now) : copyFrames(store, command, now)
}

export function runFrameDetailsCommand(
  store: FrameDetailsStore,
  command: FrameDetailsCommand,
  now: () => number = Date.now,
): FrameMetaOutcome {
  checkFrameMetaCommand(command)
  switch (command.type) {
    case 'frame-meta':
      return frameMeta(store, command, now)
    case 'move-frames':
      return moveFrames(store, command, now)
    case 'restack-frames':
      return restack(store, command, now)
    case 'set-approval':
      return setApproval(store, command, now)
    case 'agent-approval':
      return agentApproval(store, command, now)
    case 'delete-frame':
      return deleteFrame(store, command, now)
    case 'stamp-element-id':
      return stampOne(store, command)
    case 'stamp-element-ids':
      return stampMany(store, command)
  }
}

type Of<T extends FrameMetaCommandType> = Extract<FrameMetaCommand, { type: T }>

function frameMeta(store: FrameDetailsStore, command: Of<'frame-meta'>, now: () => number): FrameMetaOutcome {
  const checked = checkFrameMetaPatch(command.patch, store.pages())
  if ('refusal' in checked) return { ok: false, refusal: checked.refusal }
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  const { patch } = checked
  const next = fieldsAfter(store, before, patch, command.by, now, isDesignChange(patch, { ...before, html: '' }))
  store.updateFrame(next)
  return { ok: true, frames: [next], wrote: true, ...nothing }
}

function moveFrames(store: FrameDetailsStore, command: Of<'move-frames'>, now: () => number): FrameMetaOutcome {
  const checked = framesForMove(store.canvasId, store.pages(), command.pageId, command.frames, (id) => store.frame(id))
  if (!checked) return { ok: false, missing: true }
  const frames = checked.map(({ frame, patch }) => {
    const next = fieldsAfter(store, frame, patch, command.by, now, false)
    store.updateFrame(next)
    return next
  })
  return { ok: true, frames, wrote: frames.length > 0, ...nothing }
}

/** Every frame is checked before any is written: the order changes whole or not at all. */
function restack(store: FrameDetailsStore, command: Of<'restack-frames'>, now: () => number): FrameMetaOutcome {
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

function current(
  store: FrameDetailsStore,
  frameId: string,
  ifUpdatedAt: number | undefined,
): FrameFields | Exclude<FrameMetaOutcome, { ok: true }> {
  const before = store.frame(frameId)
  if (!before) return { ok: false, missing: true }
  if (ifUpdatedAt !== undefined && before.updatedAt !== ifUpdatedAt) return { ok: false, conflict: before }
  return before
}

/**
 * Approval belongs to the person whose version was reviewed. Record an agent acting on their behalf in
 * approvedVia.
 */
function approve(
  store: FrameDetailsStore,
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
  const stands = command.targetId === undefined && ready && isApproved(before.approval)
  if (stands || (frameStatusOf(before.approval, statuses).id === target.id && !isReopened(before.approval)))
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

function setApproval(store: FrameDetailsStore, command: Of<'set-approval'>, now: () => number): FrameMetaOutcome {
  const before = current(store, command.frameId, command.ifUpdatedAt)
  if ('ok' in before) return before
  return approve(store, before, command, command.user, command.by, undefined, now)
}

function agentApproval(store: FrameDetailsStore, command: Of<'agent-approval'>, now: () => number): FrameMetaOutcome {
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  return approve(store, before, command, command.user, command.by, command.by, now)
}

/** Deleting a main's frame can promote another frame carrying the same marker. */
function deleteFrame(store: FrameDetailsStore, command: Of<'delete-frame'>, now: () => number): FrameMetaOutcome {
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

/** Restore HTML and size using current definitions. Preserve the frame's name and position. */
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
  const { html: kept = html, ...frame } = written.frame
  const { stored, issues, changed, moved } = written
  return {
    ok: true,
    frames: [frame],
    wrote: true,
    html: { html: kept, stored: stored ?? kept },
    replaced,
    issues,
    changed,
    moved,
  }
}

/** If compaction fails, expanded HTML remains readable. A failed storage write must still propagate. */
function annotate(
  store: FrameDetailsStore,
  before: FrameFields,
  html: string,
): { frame: FrameFields; html: { html: string; stored: string } } {
  const next = annotatedFields(before)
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

export function stampRequestOf({ selector, like, elementId: id }: Of<'stamp-element-id'>): StampRequest {
  return { selector, like, id }
}

function stampOne(store: FrameDetailsStore, command: Of<'stamp-element-id'>): FrameMetaOutcome {
  const before = current(store, command.frameId, command.ifUpdatedAt)
  if ('ok' in before) return before
  if (command.streaming) return { ok: false, streaming: true }
  const stamped = store.stampElement(before.id, stampRequestOf(command))
  if (!stamped) return { ok: false, unresolved: true }
  return { ...stampedInto(store, before, stamped.html), elementId: stamped.id }
}

function stampMany(store: FrameDetailsStore, command: Of<'stamp-element-ids'>): FrameMetaOutcome {
  const { frameId, selectors, ids, streaming } = command
  const before = store.frame(frameId)
  if (!before) return { ok: false, missing: true }
  if (streaming) return { ok: false, streaming: true }
  const { html, stamps } = store.stampElements(frameId, selectors, ids)
  return { ...stampedInto(store, before, html), stamps }
}

function stampedInto(store: FrameDetailsStore, before: FrameFields, html: string | undefined) {
  if (html === undefined) return { ok: true as const, frames: [before], wrote: false, ...nothing }
  const written = annotate(store, before, html)
  return { ok: true as const, frames: [written.frame], wrote: true, html: written.html, ...nothing }
}

/**
 * Validate all sources and destination IDs before writing any copy. Preserve stacking and main markers, but
 * clear sign-off.
 */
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
  /* A component template can link to a copied frame even when its instance contains no target ID. */
  const sections = command.fromPageId ? { fromPageId: command.fromPageId, toPageId: command.pageId } : undefined
  const linking = store
    .components()
    .filter((def) => !isDeleted(def) && opensFrame(def, ids, command.fromPageId))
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
    const html = copiedHtml(store, stored, ids, linking, sections)
    store.insertFrame(copy, { html, stored: html })
    return copy
  })
  return { ok: true, frames, wrote: frames.length > 0, ...nothing }
}

/**
 * Links can hide in templates, props, overrides or slots. Expand affected instances to remap links locally
 * without changing shared definitions. Exceeding the parse budget aborts the whole copy.
 */
function copiedHtml(
  store: FrameMetaCommandStore,
  stored: string,
  ids: ReadonlyMap<string, string>,
  linking: readonly string[],
  sections?: { fromPageId: string; toPageId: string },
): string {
  const plain = remapFrameTargets(stored, ids, sections)
  if (!stored.includes('<doop-use')) return plain
  const viaInstance =
    (linking.length > 0 && store.components().some((def) => !isDeleted(def) && stored.includes(def.id))) ||
    namesFrame(plain, ids, sections?.fromPageId)
  if (!viaInstance) return plain
  const rendered = store.wakeHtml(stored)
  const remapped = remapFrameTargets(rendered, ids, sections)
  if (remapped === rendered) return plain
  return store.compactFrames ? atRest(remapped, store.components()) : remapped
}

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

/** Non-finite numeric rotations reach the command so callers get bad_rotation. */
export function checkFrameMetaCommand(command: unknown): asserts command is FrameMetaCommand {
  checkCommandObject(command)
  if (!isFrameMetaCommand(command)) throw new InvalidCommandError(`unknown type ${String(command.type)}`)
  if (command.type === 'move-frames') {
    text(command.pageId, 'pageId')
    if (command.sections !== undefined) text(command.sections, 'sections')
    if (!validSectionMoves(command.frames)) throw new InvalidCommandError('invalid frame moves')
  } else if (command.type === 'restack-frames') {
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
      if (command.fromPageId !== undefined) text(command.fromPageId, 'fromPageId')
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
