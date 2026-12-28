import { findInComparable } from './attrAngles.ts'
import { compactDocument, hostParsers, type EngineContext } from './componentEngine.ts'
import type { ComponentDef, ComponentIssue } from './components.ts'
import { withTokenBlock, type DesignToken } from './designTokens.ts'
import { editElement, type ElementChange, type ElementLeft } from './elementEdit.ts'
import { isElementId } from './elementId.ts'
import { looksEscapedHtml, repairEscapedHtml } from './escapedHtml.ts'
import { withFontFaces, type CustomFont } from './fonts.ts'
import { hostIconLinks } from './hostedIcons.ts'
import { componentsUsedBy, composeFrameHtml, sourceOf, syncComponentHead } from './frameCompose.ts'
import { contextFor, dedupeIssues, prepareStoredWrite, type FrameWriteStore } from './framePipeline.ts'
import {
  approvalAfterDesignChange,
  isDesignChange,
  nextVersion,
  normalizeFrameFields,
  pageMoveZ,
  placeNewFrame,
  type FrameFields,
  type PlacedFrame,
} from './frameFields.ts'
import { restingHtml } from './frameRest.ts'
import { newInlineData, type Existing, type InlineData, type Surface } from './inlineData.ts'
import type { Frame } from './types.ts'
import { withWebFontLinks } from './webFonts.ts'

/**
 * The frame HTML commands of the canvas write entry (server/canvas/canvasWrites.ts: `create-frame`,
 * `write-frame`, `edit-frame-html`, `edit-element`), as one host that keeps a canvas runs them over a store:
 * what the command reads, the order it checks things in, and the frame it leaves. A canvas
 * actor runs them here (actors/actorCommandStore.ts), today only as dry runs
 * (`CanvasActor.dryRun`, .context/plans/actor-owns-writes.md step 3).
 *
 * The server's local host does not run `runFrameCommand`: its actions write the frame and,
 * in the same step, everything else a write does (the room, design history, activity,
 * reveals, propagation), and they stay as they are until the cut-over. It runs the same
 * pieces this is made of: what the canvas supplies to a written document
 * (`withCanvasSupplies`), the forms an edit is matched in (`frameForms`, `editInForms`), what a
 * surface counts as already in a frame (`heldText`), the inline-data detection
 * (shared/inlineData.ts), escaped markup repaired (shared/escapedHtml.ts) and the prepared
 * document (`prepareFrameDocument`, shared/framePipeline.ts). The parity tests
 * (tests/actorCommands.test.ts) hold the sequencing here against the server's actions.
 */

/** What a canvas supplies to every frame a write finishes: its design tokens and their
 *  themes, and the fonts of the library it designs with (a workspace's, or its owner's). */
export interface CanvasSupplies {
  tokens: readonly DesignToken[]
  themes: readonly string[]
  fonts: readonly CustomFont[]
  /** where Doop serves its copies of Iconify icons (shared/hostedIcons.ts): a write points the
   *  frame's hotlinks there. Left out, hotlinks stay as written */
  iconOrigin?: string
}

/** A prepared document with what the canvas supplies to it: the values of the design tokens it
 *  names (shared/designTokens.ts), the @font-face rules for the library fonts it uses
 *  (shared/fonts.ts) and the stylesheet link for the hosted fonts it names (shared/webFonts.ts).
 *  Tokens first: a family named only through a font token is then in the document for the font
 *  scan to find. Its Iconify hotlinks point at `iconOrigin` when the supplies name one. */
export function withCanvasSupplies(html: string, supplies: CanvasSupplies): string {
  const withTokens = withTokenBlock(html, supplies.tokens, supplies.themes)
  const supplied = withWebFontLinks(withFontFaces(withTokens, supplies.fonts), supplies.fonts)
  return supplies.iconOrigin ? hostIconLinks(supplied, supplies.iconOrigin) : supplied
}

/** A document composed with the stylesheets of the components it uses and what the canvas
 *  supplies: what a frame of a canvas with these definitions and supplies is finished with
 *  (a stream's close, shared/streamCommands.ts `streamClosing`). Its stored form is `storedForm`
 *  (shared/frameCompose.ts). */
export function composeWithSupplies(
  html: string,
  components: readonly ComponentDef[],
  supplies: CanvasSupplies,
): string {
  return withCanvasSupplies(syncComponentHead(html, componentsUsedBy(html, components)), supplies)
}

/** A frame's HTML in each form an agent may have read it in: as memory holds it (`stored`:
 *  its source, instances written out), the compact form a plain read shows (instances as
 *  `<doop-use>`, nothing the canvas supplies), and the composed document (`get_frame` with
 *  `expand_components`). */
export interface FrameForms {
  stored: string
  compact: string
  composed: string
}

/** What a frame's forms are read against: the canvas's definitions, tokens and themes. */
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

/** What an agent may carry over without adding it, by the surface it writes through: over MCP
 *  every form it may have read the frame in, for the resident the frame as held alone. */
export function heldText(forms: FrameForms): string[] {
  return [forms.stored, forms.compact, forms.composed]
}

export type FrameEdit =
  | { html: string }
  | { problem: 'not_found' }
  | { problem: 'ambiguous'; count: number }
  /** the text is in what the canvas supplies to the frame, and the edit changed nothing else */
  | { problem: 'supplied' }

/**
 * One exact find-and-replace in a frame, tried in each form an agent may have copied the
 * text from: the compact form (what a plain read shows), the stored source, and the composed
 * document (the full form). The result is written as any HTML is, so it is stored as source;
 * an edit that only changed what the canvas supplies (a component's stylesheet, the token
 * block) would be dropped there, and is refused instead.
 */
export function editInForms(
  forms: FrameForms,
  find: string,
  replace: string,
  components: readonly ComponentDef[],
): FrameEdit {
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
  /* not there as written: the text may hold `<` and `>` in an attribute value where the frame
     holds `&lt;` and `&gt;` (copied before the markup was serialized again, or typed as the
     class is written in code). The same markup, so it is found (shared/attrAngles.ts) */
  for (const form of all) {
    const found = findInComparable(form, find)
    if (!found) continue
    if (found.count > 1) return { problem: 'ambiguous', count: found.count }
    const html = form.slice(0, found.start) + replace + form.slice(found.end)
    const lost = form === composed && sourceOf(html, components) === sourceOf(form, components)
    return lost && find !== replace ? { problem: 'supplied' } : { html }
  }
  return { problem: 'not_found' }
}

/* ------------------------------------------------------------------ */
/* The commands, over a store                                          */
/* ------------------------------------------------------------------ */

export type { FrameFields } from './frameFields.ts'

/** What a write may change of a frame (actions.updateFrame). */
export type FramePatchFields = Partial<
  Pick<Frame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z' | 'rotation'>
>

/** A new frame (actions.createFrame): on the canvas's first page unless `pageId` names one. */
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

/** The frame HTML commands, as a host that keeps the canvas takes them. `by` is the writer's
 *  name; `inline` the surface an agent's write came through, which refuses inline data;
 *  `keepInline` a document the server took from a person's editor, whose inline data stays
 *  (server/canvas/frames/frameAssets.ts `keep`).
 *  `create-frame` carries the id the server minted for the frame. */
export type FrameHtmlCommand =
  | {
      type: 'create-frame'
      frameId: string
      input: NewFrameFields
      by: string
      inline?: Surface
      keepInline?: boolean
    }
  | {
      type: 'write-frame'
      frameId: string
      patch: FramePatchFields
      by: string
      /** a deliberate whole-document write: a history burst on the server, nothing here */
      replace?: boolean
      ifUpdatedAt?: number
      inline?: Surface
      keepInline?: boolean
    }
  | { type: 'edit-frame-html'; frameId: string; find: string; replace: string; by: string; inline: Surface }
  | ({ type: 'edit-element'; frameId: string; by: string } & ElementChange)

/** What a frame HTML command reads and writes of one canvas: the write pipeline's store, and
 *  the frames' fields, the canvas's pages and what it supplies. Synchronous, as the pipeline is. */
export interface FrameCommandStore extends FrameWriteStore {
  /** a frame's fields, or undefined when the canvas has no such frame */
  frame(frameId: string): FrameFields | undefined
  /** a frame's HTML as memory holds it (as a reader is shown it): what an edit is matched in
   *  and a write compared with, never what anything is derived from */
  readHtml(frameId: string): string | undefined
  /** the canvas's pages, in order: the first is where a frame with no page of its own is */
  pages(): readonly string[]
  /** the frames on a page (those with no page of their own on the first), for placing and
   *  stacking a frame there */
  pageFrames(pageId: string): readonly PlacedFrame[]
  supplies(): CanvasSupplies
  /** keep a new frame, its HTML as memory holds it and as it is stored */
  insertFrame(frame: FrameFields, html: { html: string; stored: string }): void
  /** keep a frame's fields, and with `html` its HTML; without, the HTML it has stays */
  updateFrame(frame: FrameFields, html?: { html: string; stored: string }): void
  /** Close the stream open into the frame, if there is one (shared/streamCommands.ts
   *  `streamClosing`), the frame holding `html`: the HTML the close writes and who writes it
   *  (the stream's writer), when that changes what is stored. Left out by a host that keeps no
   *  streams. */
  closeStream?(frameId: string, html: string): { html: string; by: string } | undefined
}

/** What a command did: the frame it wrote, or why it wrote nothing. */
export type FrameCommandOutcome =
  | {
      ok: true
      /** the frame as memory would hold it */
      frame: Frame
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
  /** a create of a frame whose id the canvas already holds: an id is never minted twice */
  | { ok: false; exists: true }
  /** the frame has moved past the command's `ifUpdatedAt` */
  | { ok: false; conflict: FrameFields }
  /** the HTML adds inline data the frame did not hold, for the caller to word for its surface */
  | { ok: false; inline: InlineData[] }
  | { ok: false; problem: Exclude<FrameEdit, { html: string }> }
  | { ok: false; element: ElementRefusal }

/** Why an element edit was refused. */
export type ElementRefusal = Exclude<ElementLeft, 'same'>

/** A command that is not one of these, or not of its shape: refused before anything runs. */
export class InvalidCommandError extends Error {
  constructor(why: string) {
    super(`Invalid command: ${why}`)
    this.name = 'InvalidCommandError'
  }
}

/** An object (not an array, not null): what a command and its parts arrive as. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A command as it arrives, before anything looks at its type: an object with a string
 *  `type`, or an `InvalidCommandError`. Every host's check of a command starts here. */
export function checkCommandObject(command: unknown): asserts command is Record<string, unknown> & { type: string } {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (typeof command.type !== 'string') throw new InvalidCommandError('no type')
}

/** Run a frame HTML command over a store, in the order the server's local host runs it
 *  (server/canvas/canvasWrites.ts). `now` is when it runs. Nothing is rolled back here: whoever runs
 *  it runs it in a transaction, which a refusal writes nothing to anyway. The command is
 *  checked first (`checkFrameHtmlCommand`). */
export function runFrameCommand(
  store: FrameCommandStore,
  command: FrameHtmlCommand,
  now: () => number = Date.now,
): FrameCommandOutcome {
  checkFrameHtmlCommand(command)
  if (command.type === 'create-frame') return createFrame(store, command, now)
  if (command.type === 'write-frame') return writeFrame(store, command, now)
  if (command.type === 'edit-element') return changeElement(store, command, now)
  return editFrameHtml(store, command, now)
}

function createFrame(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'create-frame' }>,
  now: () => number,
): FrameCommandOutcome {
  const { input } = command
  const found = input.html && !command.keepInline ? newInlineData(input.html) : []
  if (found.length) return { ok: false, inline: found }
  if (store.frame(command.frameId)) return { ok: false, exists: true }
  /* no id yet as the pass sees it: a main marker arriving in a new frame is a copy of that main */
  /* an agent's write (it names its surface) is refused for a <doop-use> it leaves open */
  const written =
    input.html === undefined ? undefined : prepare(store, '', input.html, command.by, '', true, !!command.inline)
  const pages = store.pages()
  const pageId = input.pageId ?? pages[0]
  if (pageId === undefined || !pages.includes(pageId)) return { ok: false, missing: true }
  const time = now()
  const fields = normalizeFrameFields({
    id: command.frameId,
    canvasId: store.canvasId,
    pageId,
    name: input.name,
    ...placeNewFrame(input, store.pageFrames(pageId), time),
    width: input.width ?? 640,
    height: input.height ?? 480,
    createdAt: time,
    updatedAt: time,
    updatedBy: command.by,
    demo: input.demo,
    hidden: input.hidden,
    locked: input.locked,
    rotation: input.rotation,
  })
  const html = written?.html ?? ''
  const stored = written?.stored ?? ''
  store.insertFrame(fields, { html, stored })
  return {
    ok: true,
    frame: { ...fields, html },
    stored,
    issues: written?.issues ?? [],
    changed: written?.changed ?? [],
    moved: written?.moved ?? [],
    repaired: !!input.html && looksEscapedHtml(input.html),
  }
}

function writeFrame(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'write-frame' }>,
  now: () => number,
): FrameCommandOutcome {
  const before = store.frame(command.frameId)
  if (before && command.ifUpdatedAt !== undefined && before.updatedAt !== command.ifUpdatedAt)
    return { ok: false, conflict: before }
  // Browser socket edits can reach this writer without the app server.
  // A refusal sends the browser through the API, which can store files.
  if (command.patch.html && !command.keepInline) {
    /* a frame that is not there holds nothing: the check never depends on the lookup */
    const held: Existing = before ? () => heldBy(store, command.frameId, command.inline ?? 'resident') : ''
    const found = newInlineData(command.patch.html, held)
    if (found.length) return { ok: false, inline: found }
  }
  if (!before) return { ok: false, missing: true }
  /* an agent's whole document is refused for a <doop-use> it leaves open; a find-and-replace is
     held to its balance before it runs (server/canvas/canvasWrites.ts `unbalancedEdit`) */
  return applyWrite(store, before, command.patch, command.by, now, { refuseUnclosed: !!command.inline })
}

function editFrameHtml(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'edit-frame-html' }>,
  now: () => number,
): FrameCommandOutcome {
  const before = store.frame(command.frameId)
  const stored = before && store.readHtml(command.frameId)
  if (!before || stored === undefined) return { ok: false, missing: true }
  const edit = matchFrameEdit(formsOf(store, stored), command.find, command.replace, store.components())
  if (!edit.ok) return edit
  return applyWrite(store, before, { html: edit.html }, command.by, now)
}

function changeElement(
  store: FrameCommandStore,
  command: Extract<FrameHtmlCommand, { type: 'edit-element' }>,
  now: () => number,
): FrameCommandOutcome {
  const before = store.frame(command.frameId)
  const html = before && store.readHtml(command.frameId)
  if (!before || html === undefined) return { ok: false, missing: true }
  const edit = editElement(html, command, hostParsers)
  if (edit.ok) return applyWrite(store, before, { html: edit.html }, command.by, now)
  if (edit.left !== 'same') return { ok: false, element: edit.left }
  const frame = { ...before, html }
  return { ok: true, frame, stored: null, issues: [], changed: [], moved: [], repaired: false }
}

/** Match the agent's edit and check its result against every form it could have read. */
export function matchFrameEdit(forms: FrameForms, find: string, replace: string, components: readonly ComponentDef[]) {
  /* in whichever form the text was copied from: compact, stored, or the full form */
  const edit = editInForms(forms, find, replace, components)
  if ('problem' in edit) return { ok: false, problem: edit } as const
  /* the edited document, so a URI completed across the replacement's edges is caught too.
     Every form it may have been made in counts as what the frame already held */
  const found = newInlineData(edit.html, () => heldText(forms))
  if (found.length) return { ok: false, inline: found } as const
  return { ok: true, html: edit.html } as const
}

/** A frame's fields and HTML written as given (store.updateFrame on the server): its HTML
 *  through the pipeline, sign-off sent back to review by a design change, and a version past
 *  the one it had. A move to a page the canvas does not have writes nothing (`missing`), as
 *  the server's store refuses it, after the HTML was prepared, as there. `repair: false`: the
 *  HTML is a document the canvas held before (a restored version), prepared as it is, not
 *  decoded as escaped markup an agent sent. Every frame command that writes a frame's fields
 *  goes through this (shared/frameMetaCommands.ts too). */
export function applyWrite(
  store: FrameCommandStore,
  before: FrameFields,
  patch: FramePatchFields,
  by: string,
  now: () => number,
  {
    repair = true,
    closing = 'after',
    refuseUnclosed = false,
  }: { repair?: boolean; closing?: 'before' | 'after'; refuseUnclosed?: boolean } = {},
): FrameCommandOutcome {
  const prior = store.readHtml(before.id) ?? ''
  const { html: incoming, ...fields } = patch
  const written =
    incoming === undefined ? undefined : prepare(store, before.id, incoming, by, prior, repair, refuseUnclosed)
  if (fields.pageId !== undefined && !store.pages().includes(fields.pageId)) return { ok: false, missing: true }
  /* a restore takes over before it writes: an open stream is closed on the frame it replaces */
  const held = written && closing === 'before' ? closeOpenStream(store, before, prior, now) : { before, html: prior }
  const html = written?.html ?? held.html
  const designChanged = isDesignChange(
    { html: written?.html, width: fields.width, height: fields.height },
    { ...held.before, html: held.html },
  )
  const next = fieldsAfter(store, held.before, fields, by, now, designChanged)
  store.updateFrame(next, written && { html: written.html, stored: written.stored })
  /* a write that changed the HTML ends an open stream, as the server's updateFrame does */
  const closed =
    written && closing === 'after' && written.html !== prior ? closeOpenStream(store, next, html, now) : undefined
  return {
    ok: true,
    frame: { ...(closed?.before ?? next), html: closed?.html ?? html },
    stored: closed?.stored ?? written?.stored ?? null,
    issues: written?.issues ?? [],
    changed: written?.changed ?? [],
    moved: written?.moved ?? [],
    repaired: repair && incoming !== undefined && looksEscapedHtml(incoming),
  }
}

/** The frame's open stream closed (`closeStream`), the frame holding `html`: written again,
 *  under the stream's writer, when the close changes what is stored. */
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
  const stored = store.compactFrames ? restingHtml(closing.html, store.components()) : closing.html
  store.updateFrame(next, { html: closing.html, stored })
  return { before: next, html: closing.html, stored }
}

/** A frame's fields after a write of `changes`, as the server's store leaves them
 *  (store.updateFrame): a frame moved to another page in front there unless it is given a
 *  place, sign-off sent back to review by a design change, a version past the one it had and
 *  the writer's name. Nothing is kept: the caller keeps what this answers. */
export function fieldsAfter(
  store: Pick<FrameCommandStore, 'pageFrames'>,
  before: FrameFields,
  changes: Partial<Omit<FrameFields, 'id' | 'canvasId' | 'createdAt' | 'updatedAt' | 'updatedBy'>>,
  by: string,
  now: () => number,
  designChanged: boolean,
): FrameFields {
  const moved =
    changes.pageId !== undefined && changes.pageId !== before.pageId && changes.z === undefined
      ? { z: pageMoveZ(store.pageFrames(changes.pageId), before.z) }
      : {}
  const next = normalizeFrameFields({
    ...before,
    ...changes,
    ...moved,
    updatedAt: nextVersion(now(), before.updatedAt),
    updatedBy: by,
  })
  if (designChanged && next.approval) next.approval = approvalAfterDesignChange(next.approval)
  return next
}

/** The incoming HTML prepared, finished with what the canvas supplies and brought to the
 *  forms it is held and stored in, as the server's write does (actions.prepareWrite). */
function prepare(
  store: FrameCommandStore,
  frameId: string,
  incoming: string,
  by: string,
  prior: string,
  repair = true,
  refuseUnclosed = false,
) {
  const supplies = store.supplies()
  const document = repair ? repairEscapedHtml(incoming) : incoming
  const write = prepareStoredWrite(store, frameId, document, by, prior, (html) => withCanvasSupplies(html, supplies), {
    refuseUnclosed,
  })
  return { ...write, issues: dedupeIssues(write.issues) }
}

function formsOf(store: FrameCommandStore, stored: string): FrameForms {
  const { tokens, themes } = store.supplies()
  return frameForms(stored, { components: store.components(), tokens, themes }, contextFor(store))
}

/** What the surface counts as already in the frame (server/canvas/canvasWrites.ts `heldOf`). */
function heldBy(store: FrameCommandStore, frameId: string, surface: Surface): string | string[] {
  const stored = store.readHtml(frameId) ?? ''
  return surface === 'mcp' ? heldText(formsOf(store, stored)) : stored
}

/* ------------------------------------------------------------------ */
/* A command's shape, checked where it arrives                         */
/* ------------------------------------------------------------------ */

/** The surfaces an agent's write can come through (shared/inlineData.ts `Surface`). */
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

/** Each field of `fields` one of `allowed`, of its kind (a number finite), or absent. */
function checkFields(fields: Record<string, unknown>, allowed: readonly string[], what: string) {
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.includes(key)) throw new InvalidCommandError(`${what} has no field ${key}`)
    if (value === undefined) continue
    const kind = FIELD_KINDS[key as keyof typeof FIELD_KINDS]
    if (typeof value !== kind || (kind === 'number' && !Number.isFinite(value)))
      throw new InvalidCommandError(`${what}.${key} is not a ${kind === 'number' ? 'finite number' : kind}`)
  }
}

/** A frame HTML command as it arrives (over the network, as JSON): one of these, of its shape,
 *  or an `InvalidCommandError` saying what is wrong, before anything is read or written. */
export function checkFrameHtmlCommand(command: unknown): asserts command is FrameHtmlCommand {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (typeof command.frameId !== 'string' || !command.frameId) throw new InvalidCommandError('no frame id')
  if (typeof command.by !== 'string') throw new InvalidCommandError('no writer')
  if (command.inline !== undefined && !SURFACES.includes(command.inline))
    throw new InvalidCommandError('unknown surface')
  if (command.keepInline !== undefined && typeof command.keepInline !== 'boolean')
    throw new InvalidCommandError('keepInline is not a boolean')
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
