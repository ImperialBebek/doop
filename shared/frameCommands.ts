import { isRecord } from './isRecord.ts'
import { findInComparable } from './attrAngles.ts'
import { compactDocument, hostParsers, type EngineContext } from './componentEngine.ts'
import type { ComponentDef, ComponentIssue } from './components.ts'
import { withTokenBlock, type DesignToken } from './designTokens.ts'
import { editElement, type ElementChange, type ElementLeft } from './elementEdit.ts'
import { isElementId } from './elementId.ts'
import { decodeEscapedHtml, looksEscapedHtml } from './escapedHtml.ts'
import { withFontFaces, type CustomFont } from './fonts.ts'
import { hostIconLinks } from './hostedIcons.ts'
import { componentsUsedBy, composeFrameHtml, sourceOf, syncComponentHead } from './frameCompose.ts'
import { contextFor, type FrameWriteStore, type PreparedHtml, type PrepareOptions } from './framePipeline.ts'
import { fieldsAfter, isDesignChange, newFrameFields, type FrameFields, type PlacedFrame } from './frameFields.ts'
import { restingHtml } from './frameRest.ts'
import { frameEditExcerpt } from './frameEditExcerpt.ts'
import { newInlineData, type Existing, type InlineData, type Surface } from './inlineData.ts'
import type { StreamStore } from './streamCommands.ts'
import type { Frame } from './types.ts'
import { withWebFontLinks } from './webFonts.ts'
import { WriteRefusedError } from './writeRefusal.ts'

export interface CanvasSupplies {
  tokens: readonly DesignToken[]
  themes: readonly string[]
  fonts: readonly CustomFont[]
  /** Omit to keep the original Iconify links. */
  iconOrigin?: string
}

/** Insert tokens before scanning for fonts. A font family may appear only in a token. */
export function withCanvasSupplies(html: string, supplies: CanvasSupplies): string {
  const withTokens = withTokenBlock(html, supplies.tokens, supplies.themes)
  const supplied = withWebFontLinks(withFontFaces(withTokens, supplies.fonts), supplies.fonts)
  return supplies.iconOrigin ? hostIconLinks(supplied, supplies.iconOrigin) : supplied
}

export function composeWithSupplies(
  html: string,
  components: readonly ComponentDef[],
  supplies: CanvasSupplies,
): string {
  return withCanvasSupplies(syncComponentHead(html, componentsUsedBy(html, components)), supplies)
}

/** Agents can copy text from any of these forms. Here stored means in-memory source with instances expanded. */
export interface FrameForms {
  stored: string
  compact: string
  composed: string
}

export interface FormsSource {
  components: readonly ComponentDef[]
  tokens: readonly DesignToken[]
  themes: readonly string[]
}

export function frameForms(stored: string, source: FormsSource, ctx: EngineContext): FrameForms {
  return {
    stored,
    compact: sourceOf(compactDocument(stored, ctx), source.components),
    composed: composeFrameHtml(stored, source),
  }
}

export function heldText(forms: FrameForms): string[] {
  return [forms.stored, forms.compact, forms.composed]
}

export type FrameEdit =
  | { html: string }
  | { problem: 'not_found'; excerpt?: string }
  | { problem: 'ambiguous'; count: number }
  /** the text is in what the canvas supplies to the frame, and the edit changed nothing else */
  | { problem: 'supplied' }

/** Reject edits confined to generated styles because saving the source would silently discard them. */
function editInForms(forms: FrameForms, find: string, replace: string, components: readonly ComponentDef[]): FrameEdit {
  const { compact, stored, composed } = forms
  const all = new Set([compact, stored, composed])
  for (const form of all) {
    const count = form.split(find).length - 1
    if (count > 1) return { problem: 'ambiguous', count }
    if (count === 0) continue
    const html = form.replace(find, () => replace)
    const lost = form === composed && sourceOf(html, components) === sourceOf(form, components)
    return lost && find !== replace ? { problem: 'supplied' } : { html }
  }
  /* Attribute values copied before serialization may use literal angle brackets. */
  for (const form of all) {
    const found = findInComparable(form, find)
    if (!found) continue
    if (found.count > 1) return { problem: 'ambiguous', count: found.count }
    const html = form.slice(0, found.start) + replace + form.slice(found.end)
    const lost = form === composed && sourceOf(html, components) === sourceOf(form, components)
    return lost && find !== replace ? { problem: 'supplied' } : { html }
  }
  const excerpt = frameEditExcerpt(compact, find)
  return { problem: 'not_found', ...(excerpt && { excerpt }) }
}

export type { FrameFields } from './frameFields.ts'

export type FramePatchFields = Partial<
  Pick<Frame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z' | 'rotation'>
>

/** Frames without a page ID belong to the first page. */
export interface NewFrameFields {
  name: string
  pageId?: string
  x?: number
  y?: number
  width?: number
  height?: number
  html?: string
  demo?: boolean
  hidden?: boolean
  locked?: boolean
  z?: number
  rotation?: number
}

/**
 * Older servers identify agents by surface alone. keepInline permits data from an editor save or a previously
 * checked document.
 */
export type FrameHtmlCommand =
  | {
      type: 'create-frame'
      frameId: string
      input: NewFrameFields
      by: string
      agent?: boolean
      inline?: Surface
      keepInline?: boolean
    }
  | {
      type: 'write-frame'
      frameId: string
      patch: FramePatchFields
      by: string
      agent?: boolean
      /** a deliberate whole-document write, which may replace a design another agent streams */
      replace?: boolean
      ifUpdatedAt?: number
      inline?: Surface
      keepInline?: boolean
    }
  | {
      type: 'edit-frame-html'
      frameId: string
      find: string
      replace: string
      by: string
      agent?: boolean
      inline: Surface
    }
  | ({ type: 'edit-element'; frameId: string; by: string; agent?: boolean } & ElementChange)

export interface FrameCommandStore extends FrameWriteStore, Pick<StreamStore, 'stream'> {
  frame(frameId: string): FrameFields | undefined
  /** A multi-canvas host must check IDs across all canvases. */
  frameIdTaken(frameId: string): boolean
  /** Match edits against in-memory HTML even when the persisted form is compact. */
  readHtml(frameId: string): string | undefined
  /** the canvas's pages, in order: the first is where a frame with no page of its own is */
  pages(): readonly string[]
  pageFrames(pageId: string): readonly PlacedFrame[]
  supplies(): CanvasSupplies
  /** An empty frame ID denotes a new frame. The server may supply a worker-prepared document here. */
  prepareWhole(
    frameId: string,
    html: string,
    prior: string,
    by: string,
    carried: readonly ComponentIssue[],
    options?: PrepareOptions,
  ): PreparedHtml
  insertFrame(frame: FrameFields, html: WrittenHtml): void
  /** Omit HTML to preserve the existing document. */
  updateFrame(frame: FrameFields, html?: WrittenHtml): void
  /** Attribute any final rewrite to the stream's author. */
  closeStream?(frameId: string, html: string): { html: string; by: string } | undefined
}

export type WrittenHtml = Pick<PreparedHtml, 'html' | 'map'> & { stored: string }

export type FrameCommandOutcome =
  | {
      ok: true
      frame: FrameFields & { html?: string }
      /** its HTML as stored; null when the write did not touch the HTML */
      stored: string | null
      issues: ComponentIssue[]
      /** components whose main this write changed, and whose main only moved */
      changed: ComponentDef[]
      moved: ComponentDef[]
      /** the HTML arrived escaped and was decoded (shared/escapedHtml.ts) */
      repaired: boolean
    }
  /** no such frame, or a page the canvas does not have (the server's store answers both alike) */
  | { ok: false; missing: true }
  | { ok: false; exists: true }
  | { ok: false; conflict: FrameFields }
  | { ok: false; inline: InlineData[] }
  | { ok: false; problem: Exclude<FrameEdit, { html: string }> }
  | { ok: false; element: ElementRefusal }

export type ElementRefusal = Exclude<ElementLeft, 'same'>

export class InvalidCommandError extends Error {
  constructor(why: string) {
    super(`Invalid command: ${why}`)
    this.name = 'InvalidCommandError'
  }
}

/** Validate the discriminator before dispatch on either host. */
export function checkCommandObject(command: unknown): asserts command is Record<string, unknown> & { type: string } {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (typeof command.type !== 'string') throw new InvalidCommandError('no type')
}

/** The caller owns the transaction and rollback. */
export function runFrameCommand(
  store: FrameCommandStore,
  command: FrameHtmlCommand,
  now: () => number = Date.now,
): FrameCommandOutcome {
  checkFrameHtmlCommand(command)
  if (command.type === 'create-frame') return createFrame(store, command, now)
  if (command.type === 'write-frame') return writeFrame(store, command, now)
  return command.type === 'edit-element' ? changeElement(store, command, now) : editFrameHtml(store, command, now)
}

function createFrame(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'create-frame' }>,
  now: () => number,
): FrameCommandOutcome {
  const { frameId, input, by } = command
  const found = input.html && !command.keepInline ? newInlineData(input.html) : []
  if (found.length) return { ok: false, inline: found }
  if (store.frameIdTaken(frameId)) return { ok: false, exists: true }
  const pages = store.pages()
  const pageId = input.pageId ?? pages[0]
  if (pageId === undefined || !pages.includes(pageId)) return { ok: false, missing: true }
  /* no id yet as the pass sees it: a main marker arriving in a new frame is a copy of that main */
  const refuseUnclosed = refusesUnclosed(store, command, now())
  const written = input.html === undefined ? EMPTY : prepare(store, '', input.html, '', by, { refuseUnclosed })
  const made = { id: frameId, canvasId: store.canvasId, pageId }
  const fields = newFrameFields(input, made, store.pageFrames(pageId), by, now())
  store.insertFrame(fields, written)
  return { ...written, ok: true, frame: { ...fields, html: written.html } }
}

function writeFrame(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'write-frame' }>,
  now: () => number,
): FrameCommandOutcome {
  const { frameId, patch, by, ifUpdatedAt } = command
  const before = store.frame(frameId)
  if (before && ifUpdatedAt !== undefined && before.updatedAt !== ifUpdatedAt) return { ok: false, conflict: before }
  // Browser socket edits can reach this writer without the app server.
  // A refusal sends the browser through the API, which can store files.
  if (patch.html && !command.keepInline) {
    /* a frame that is not there holds nothing: the check never depends on the lookup */
    const held: Existing = before ? () => heldBy(store, frameId, command.inline ?? 'resident') : ''
    const found = newInlineData(patch.html, held)
    if (found.length) return { ok: false, inline: found }
  }
  if (!before) return { ok: false, missing: true }
  const refuseUnclosed = patch.html !== undefined && refusesUnclosed(store, command, now(), command.replace)
  return applyWrite(store, before, patch, by, now, { refuseUnclosed })
}

function editFrameHtml(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'edit-frame-html' }>,
  now: () => number,
): FrameCommandOutcome {
  const { frameId, find, replace, by } = command
  const before = store.frame(frameId)
  const held = before && store.readHtml(frameId)
  if (!before || held === undefined) return { ok: false, missing: true }
  const refuseUnclosed = refusesUnclosed(store, command, now())
  const edit = matchFrameEdit(formsOf(store, held), find, replace, store.components())
  if (!edit.ok) return edit
  return applyWrite(store, before, { html: edit.html }, by, now, { refuseUnclosed })
}

/** An element that reads as asked already is a save sent twice: nothing is written. */
function changeElement(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'edit-element' }>,
  now: () => number,
): FrameCommandOutcome {
  const { frameId, by } = command
  const before = store.frame(frameId)
  const held = before && store.readHtml(frameId)
  if (!before || held === undefined) return { ok: false, missing: true }
  const refuseUnclosed = refusesUnclosed(store, command, now())
  const edit = editElement(held, command, hostParsers)
  if (edit.ok) return applyWrite(store, before, { html: edit.html }, by, now, { refuseUnclosed })
  return edit.left === 'same' ? { ...EMPTY, ok: true, frame: before, stored: null } : { ok: false, element: edit.left }
}

const STREAM_IDLE_MS = 30_000

export function isAbandoned({ lastActivity }: { lastActivity: number }, now: number): boolean {
  return now - lastActivity > STREAM_IDLE_MS
}

/**
 * The streaming agent may leave tags open for later chunks. Other agents must wait or replace the design. For an
 * abandoned stream, the caller settles it before retrying.
 */
export function refusesUnclosed(
  store: Pick<FrameCommandStore, 'stream'>,
  {
    frameId,
    by,
    inline,
    agent = inline !== undefined,
  }: { frameId: string; by: string; agent?: boolean; inline?: Surface },
  now: number,
  replace = false,
): boolean {
  if (!agent) return false
  if (replace) return true
  const stream = store.stream(frameId)
  if (!stream) return true
  const streamer = stream.actor.name
  const refusal = `Refused, nothing was written: ${streamer} is streaming this frame. Wait for its stream to finish, or replace the whole design with set_frame_html.`
  if (isAbandoned(stream, now)) throw new WriteRefusedError(refusal, { frameId, lastActivity: stream.lastActivity })
  if (streamer === by) return false
  throw new WriteRefusedError(refusal)
}

export function matchFrameEdit(forms: FrameForms, find: string, replace: string, components: readonly ComponentDef[]) {
  const edit = editInForms(forms, find, replace, components)
  if ('problem' in edit) return { ok: false, problem: edit } as const
  /* Check the entire result because a replacement can complete a URI across either boundary. */
  const found = newInlineData(edit.html, () => heldText(forms))
  if (found.length) return { ok: false, inline: found } as const
  return { ok: true, html: edit.html } as const
}

/** Restores disable repair because saved HTML may contain intentional escape sequences. */
export function applyWrite(
  store: FrameCommandStore,
  before: FrameFields,
  { html: incoming, ...fields }: FramePatchFields,
  by: string,
  now: () => number,
  {
    repair = true,
    closing = 'after',
    refuseUnclosed = false,
  }: { repair?: boolean; closing?: 'before' | 'after'; refuseUnclosed?: boolean } = {},
): FrameCommandOutcome {
  if (fields.pageId !== undefined && !store.pages().includes(fields.pageId)) return { ok: false, missing: true }
  if (incoming === undefined) {
    const next = fieldsAfter(store, before, fields, by, now, isDesignChange(fields, { ...before, html: '' }))
    store.updateFrame(next)
    return { ...EMPTY, ok: true, frame: next, stored: null }
  }
  const prior = store.readHtml(before.id) ?? ''
  const written = prepare(store, before.id, incoming, prior, by, { repair, refuseUnclosed })
  /* a restore takes over before it writes: an open stream is closed on the frame it replaces */
  const held = closing === 'before' ? closeOpenStream(store, before, prior, now) : { before, html: prior }
  const designChanged = isDesignChange({ ...fields, html: written.html }, { ...held.before, html: held.html })
  const next = fieldsAfter(store, held.before, fields, by, now, designChanged)
  store.updateFrame(next, written)
  const closed =
    closing === 'after' && written.html !== prior ? closeOpenStream(store, next, written.html, now) : undefined
  return {
    ...written,
    ok: true,
    frame: { ...(closed?.before ?? next), html: closed?.html ?? written.html },
    stored: closed?.stored ?? written.stored,
  }
}

/** A close can write again under the stream's author. */
function closeOpenStream(
  store: FrameCommandStore,
  before: FrameFields,
  html: string,
  now: () => number,
): { before: FrameFields; html: string; stored?: string } {
  const closing = store.closeStream?.(before.id, html)
  if (!closing) return { before, html }
  const designChanged = isDesignChange({ html: closing.html }, { ...before, html })
  const next = fieldsAfter(store, before, {}, closing.by, now, designChanged)
  const stored = atRest(store, closing.html)
  store.updateFrame(next, { html: closing.html, stored })
  return { before: next, html: closing.html, stored }
}

function prepare(
  store: FrameCommandStore,
  frameId: string,
  incoming: string,
  prior: string,
  by: string,
  { repair = true, refuseUnclosed }: { repair?: boolean; refuseUnclosed: boolean },
) {
  const repaired = repair && looksEscapedHtml(incoming)
  const document = repaired ? decodeEscapedHtml(incoming) : incoming
  const written = store.prepareWhole(frameId, document, prior, by, [], { refuseUnclosed })
  return { ...written, stored: atRest(store, written.html), repaired }
}

const EMPTY = { html: '', stored: '', issues: [], changed: [], moved: [], repaired: false }

function atRest(store: FrameCommandStore, html: string): string {
  return store.compactFrames ? restingHtml(html, store.components()) : html
}

function formsOf(store: FrameCommandStore, stored: string): FrameForms {
  const { tokens, themes } = store.supplies()
  return frameForms(stored, { components: store.components(), tokens, themes }, contextFor(store))
}

/** MCP can return any form of the document. The resident sees only the in-memory source. */
function heldBy(store: FrameCommandStore, frameId: string, surface: Surface): string | string[] {
  const stored = store.readHtml(frameId) ?? ''
  return surface === 'mcp' ? heldText(formsOf(store, stored)) : stored
}

export const SURFACES: readonly unknown[] = ['mcp', 'resident']
const FIELD_KINDS = {
  name: 'string',
  pageId: 'string',
  x: 'number',
  y: 'number',
  width: 'number',
  height: 'number',
  html: 'string',
  demo: 'boolean',
  hidden: 'boolean',
  locked: 'boolean',
  z: 'number',
  rotation: 'number',
} as const
const PATCH_FIELDS = ['name', 'pageId', 'x', 'y', 'width', 'height', 'html', 'hidden', 'locked', 'z', 'rotation']

function checkFields(fields: Record<string, unknown>, allowed: readonly string[], what: string) {
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.includes(key)) throw new InvalidCommandError(`${what} has no field ${key}`)
    if (value === undefined) continue
    const kind = FIELD_KINDS[key as keyof typeof FIELD_KINDS]
    if (typeof value !== kind || (kind === 'number' && !Number.isFinite(value)))
      throw new InvalidCommandError(`${what}.${key} is not a ${kind === 'number' ? 'finite number' : kind}`)
  }
}

export function checkFrameHtmlCommand(command: unknown): asserts command is FrameHtmlCommand {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (typeof command.frameId !== 'string' || !command.frameId) throw new InvalidCommandError('no frame id')
  if (typeof command.by !== 'string') throw new InvalidCommandError('no writer')
  if (command.inline !== undefined && !SURFACES.includes(command.inline))
    throw new InvalidCommandError('unknown surface')
  for (const flag of ['agent', 'keepInline'] as const)
    if (command[flag] !== undefined && typeof command[flag] !== 'boolean')
      throw new InvalidCommandError(`${flag} is not a boolean`)
  if (command.type === 'create-frame') {
    if (!isRecord(command.input)) throw new InvalidCommandError('create-frame has no input')
    checkFields(command.input, Object.keys(FIELD_KINDS), 'input')
    if (typeof command.input.name !== 'string') throw new InvalidCommandError('input has no name')
    return
  }
  if (command.type === 'write-frame') {
    if (!isRecord(command.patch)) throw new InvalidCommandError('write-frame has no patch')
    checkFields(command.patch, PATCH_FIELDS, 'patch')
    if (command.ifUpdatedAt !== undefined && !Number.isFinite(command.ifUpdatedAt))
      throw new InvalidCommandError('ifUpdatedAt is not a finite number')
    if (command.replace !== undefined && typeof command.replace !== 'boolean')
      throw new InvalidCommandError('replace is not a boolean')
    return
  }
  if (command.type === 'edit-frame-html') {
    if (typeof command.find !== 'string' || !command.find) throw new InvalidCommandError('find is empty')
    if (typeof command.replace !== 'string') throw new InvalidCommandError('replace is not a string')
    if (command.inline === undefined) throw new InvalidCommandError('edit-frame-html names no surface')
    return
  }
  if (command.type === 'edit-element') {
    if (!isElementId(command.element)) throw new InvalidCommandError('element is not an element id')
    if (typeof command.html !== 'string') throw new InvalidCommandError('html is not a string')
    if (command.was !== undefined && typeof command.was !== 'string')
      throw new InvalidCommandError('was is not a string')
    return
  }
  throw new InvalidCommandError(`unknown type ${String(command.type)}`)
}
