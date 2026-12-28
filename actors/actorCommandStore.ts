import type { ComponentIssueCode } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { DryRunIssueCode } from './actor.ts'
import type { CustomFont } from '../shared/fonts.ts'
import {
  InvalidCommandError,
  checkCommandObject,
  checkFrameHtmlCommand,
  isRecord,
  withCanvasSupplies,
  type CanvasSupplies,
  type FrameCommandStore,
  type WrittenHtml,
} from '../shared/frameCommands.ts'
import { TOKEN_COMMAND_TYPES, checkTokenCommand } from '../shared/tokenCommands.ts'
import { checkComponentCommand, isComponentCommand } from '../shared/componentCommands.ts'
import { hostParsers } from '../shared/componentEngine.ts'
import { stampAll, stampOne, type StampRequest } from '../shared/elementIds.ts'
import { normalizeFrameFields, type FrameFields } from '../shared/frameFields.ts'
import { checkFrameMetaCommand, isFrameMetaCommand, type FrameMetaCommandStore } from '../shared/frameMetaCommands.ts'
import { readStored } from '../shared/frameWake.ts'
import {
  STREAM_COMMAND_TYPES,
  carryStream,
  checkCarriedStream,
  checkStreamCommand,
  streamClosing,
  type CarriedStream,
  type StreamRecord,
  type StreamStore,
} from '../shared/streamCommands.ts'
import type { FrameApproval } from '../shared/types.ts'
import type { ComponentDef, ComponentIssue } from '../shared/components.ts'
import {
  dedupeIssues,
  prepareFrameDocument,
  type LibraryAdoption,
  type PrepareOptions,
} from '../shared/framePipeline.ts'
import {
  AttachedLibrary,
  takeUpNamed,
  checkLibraryCommand,
  checkLibraryFields,
  isLibraryCommand,
  type LibraryAttachment,
} from '../shared/libraryCommands.ts'
import {
  canvasSettingText,
  deleteFrameRow,
  deleteStreamRow,
  designTokenTexts,
  frameFields,
  frameRowOf,
  insertFrameRow,
  pageFrameBoxes,
  stackedFrameIds,
  storedFrame,
  streamFrameIds,
  streamRow,
  updateFrameRow,
  updateStreamRow,
  writeStreamRow,
  type SqlDatabase,
} from './actor-db/rows.ts'
import { ActorWriteStore, type WriteSettings, type WriteStoreOptions } from './actorWriteStore.ts'

/**
 * A canvas actor's SQLite as the frame commands of the canvas write entry read and write it
 * (shared/frameCommands.ts, shared/frameMetaCommands.ts): the write pipeline's store (actors/actorWriteStore.ts),
 * and beside it the frames' fields and the design tokens and themes the actor keeps. What
 * the actor does not keep comes with the command (`CommandSettings`): the canvas's pages,
 * which the server owns, and the fonts of the canvas's library (a workspace's or the
 * owner's, server/assets/fonts.ts). Synchronous, as the pipeline is, through
 * actors/actor-db/rows.ts; it opens no transaction, whoever runs the command does.
 */

/** The canvas's token themes in `canvas_settings`, as the server sends them (server/canvas/actor/actorContent.ts). */
export const THEMES_KEY = 'tokenThemes'

export interface CommandSettings extends WriteSettings {
  /** the fonts of the library the canvas designs with */
  fonts: readonly CustomFont[]
  /** the canvas's pages, in order */
  pages: readonly string[]
  /** the canvas's Components page (where a component's new main goes), when it has one */
  componentsPage?: string
  /** the seed of the stream every element id and part key the command mints is drawn from
   *  (shared/elementId.ts `withIdStream`), whatever its kind: the server mints it with the
   *  command. A component command's own `ids.seed`, when it has one, is drawn from inside it */
  seed?: string
  /** the streams open into the canvas's frames as the server holds them, by frame: kept in
   *  place of this actor's own before the command runs (`carryStream`), every other stream
   *  dropped. Left out, the actor's own are read. */
  streams?: readonly (CarriedStream & { frameId: string })[]
}

/** What a command says of the workspace libraries (actors/actor.ts `DryRunLibraryFields`). */
export interface LibraryFields {
  libraryChecked?: boolean
  library?: LibraryAttachment
}

export class ActorCommandStore
  extends ActorWriteStore
  implements FrameCommandStore, FrameMetaCommandStore, StreamStore
{
  private supplied: CanvasSupplies | undefined
  /* the base each stream row holds, as read or written by this store: a chunk that keeps the
     same base writes the rest of the row and leaves the base, the whole design it replaced */
  private readonly heldBases = new Map<string, string>()
  /** names the command needs that the canvas does not have and a library may publish, while
   *  nobody resolved them (`libraryChecked`, `library`): whoever runs the command refuses it */
  readonly needs = new Set<string>()
  /** definitions the command's frame writes took up from a library: the tokens they name are
   *  carried once the command has run, as the server carries them once such a write lands */
  readonly adoptedInWrites: ComponentDef[] = []
  /** what the server resolved of the libraries, when it sent it */
  readonly library: AttachedLibrary | undefined
  private readonly libraryChecked: boolean

  protected readonly commandSettings: CommandSettings
  protected readonly writeOptions: WriteStoreOptions
  /** the host's clock, which what it takes up is stamped with */
  protected readonly clock: () => number

  /** With `streams` in the settings, the server's open streams are kept in place of the rows
   *  first, so a dry run starts from the server's state. */
  constructor(
    db: SqlDatabase,
    canvasId: string,
    commandSettings: CommandSettings,
    writeOptions: WriteStoreOptions = {},
    { libraryChecked, library }: LibraryFields = {},
    clock: () => number = Date.now,
  ) {
    super(db, canvasId, commandSettings, writeOptions)
    this.commandSettings = commandSettings
    this.writeOptions = writeOptions
    this.clock = clock

    this.library = library && new AttachedLibrary(library)
    /* an attachment answers the names it lists; one it does not list is asked for again */
    this.libraryChecked = libraryChecked === true
    const { streams } = commandSettings
    if (!streams) return
    const carried = new Set(streams.map((stream) => stream.frameId))
    for (const frameId of streamFrameIds(this.db)) if (!carried.has(frameId)) this.dropStream(frameId)
    for (const { frameId, ...stream } of streams) carryStream(this, frameId, stream)
  }

  /**
   * A name the canvas lacks, met by a frame write's pipeline. Only the server can say what a
   * workspace library publishes: unresolved, the name is kept (`needs`) and the command
   * refused. With what the server resolved attached, the name is taken up as the server takes
   * it up (shared/libraryCommands.ts `adoptionOf`: local names already won, since this is
   * reached only for a name no definition here has; at most `MAX_COMPONENTS`; linked to the
   * publication): saved here, in this command's transaction. A name published by more than one
   * library is the issue the server found; one the attachment lists unresolved is unknown; one
   * it does not list (only an adopted component's template names it) is asked for again
   * (`needs`), so the server resolves it in another round (server/canvas/components/libraryAttachment.ts).
   */
  missingComponent(ref: string, adoption: LibraryAdoption, issues: ComponentIssue[]): ComponentDef | undefined {
    const named = this.library?.named(ref) ?? 'unasked'
    if (named === 'unasked') {
      /* nobody resolved it: refused, unless the sender says nothing it names is a library's */
      if (!this.libraryChecked) this.needs.add(ref)
      return undefined
    }
    const before = adoption.added.length
    const def = takeUpNamed(this, named, adoption, issues, this.library!.origin, this.clock())
    this.tookUp(adoption.added.slice(before))
    return def
  }

  /** Definitions a frame write took up, kept for the carry of their tokens. */
  protected tookUp(defs: readonly ComponentDef[]): void {
    this.adoptedInWrites.push(...defs)
  }

  /** The tokens and themes are read again when next asked for (a carry created tokens). */
  protected forgetSupplies(): void {
    this.supplied = undefined
  }

  frame(frameId: string): FrameFields | undefined {
    const row = frameFields(this.db, frameId)
    if (!row) return undefined
    return normalizeFrameFields({
      ...row,
      approval: row.approval === null ? null : (JSON.parse(row.approval) as FrameApproval),
    })
  }

  frameIdTaken(frameId: string): boolean {
    return this.frame(frameId) !== undefined
  }

  pages(): readonly string[] {
    return this.commandSettings.pages
  }

  pageFrames(pageId: string) {
    const first = this.commandSettings.pages[0] === pageId
    return pageFrameBoxes(this.db, pageId, first).map(({ z, ...box }) => (z === null ? box : { ...box, z }))
  }

  /** Read once a command: the tokens and themes it finishes a write with are what the
   *  canvas had when it began, as the server's are for one write. */
  supplies(): CanvasSupplies {
    this.supplied ??= {
      tokens: designTokenTexts(this.db).map((text) => JSON.parse(text) as DesignToken),
      themes: themesOf(canvasSettingText(this.db, THEMES_KEY)),
      fonts: this.commandSettings.fonts,
    }
    return this.supplied
  }

  prepareWhole(
    frameId: string,
    html: string,
    prior: string,
    by: string,
    carried: readonly ComponentIssue[],
    options: PrepareOptions = {},
  ) {
    const supplies = this.supplies()
    const finish = (composed: string) => withCanvasSupplies(composed, supplies)
    const prepared = prepareFrameDocument(this, frameId, html, by, prior, finish, options)
    return { ...prepared, issues: dedupeIssues([...carried, ...prepared.issues]) }
  }

  insertFrame(frame: FrameFields, html: WrittenHtml): void {
    insertFrameRow(this.db, { ...frameRowOf(frame), html: html.stored })
    this.forgetFrame(frame.id)
  }

  updateFrame(frame: FrameFields, html?: WrittenHtml): void {
    updateFrameRow(this.db, { ...frameRowOf(frame), ...(html ? { html: html.stored } : {}) })
    this.forgetFrame(frame.id)
  }

  storedHtml(frameId: string): string | undefined {
    return storedFrame(this.db, frameId)?.html
  }

  /* a stamp parses with the engine's parsers, so it is charged to the command's parse budget */
  stampElement(frameId: string, request: StampRequest) {
    return stampOne(this.frameHtml(frameId) ?? '', request, hostParsers)
  }

  stampElements(frameId: string, selectors: readonly string[], ids?: readonly string[]) {
    return stampAll(this.frameHtml(frameId) ?? '', selectors, ids, hostParsers)
  }

  /** A frame deleted takes its stream with it, as the server ends one before it deletes. */
  deleteFrame(frameId: string): void {
    deleteFrameRow(this.db, frameId)
    deleteStreamRow(this.db, frameId)
    this.forgetFrame(frameId)
  }

  /** The stream open into a frame, kept in its row beside the frame (shared/streamCommands.ts). */
  stream(frameId: string): StreamRecord | undefined {
    const row = streamRow(this.db, frameId)
    if (!row) return undefined
    return {
      actor: JSON.parse(row.actor) as StreamRecord['actor'],
      escaped: !!row.escaped,
      lastActivity: row.lastActivity,
      base: this.remember(frameId, row.base),
      tail: row.tail,
      issues: JSON.parse(row.issues) as StreamRecord['issues'],
      renames: JSON.parse(row.renames) as StreamRecord['renames'],
    }
  }

  keepStream(frameId: string, record: StreamRecord): void {
    const { actor, issues, renames, base, ...rest } = record
    const row = {
      frameId,
      ...rest,
      actor: { ...actor },
      issues: issues.map((issue) => ({ ...issue })),
      renames: renames.map((rename) => ({ ...rename })),
    }
    if (this.heldBases.get(frameId) === base) return updateStreamRow(this.db, row)
    writeStreamRow(this.db, { ...row, base })
    this.remember(frameId, base)
  }

  dropStream(frameId: string): void {
    deleteStreamRow(this.db, frameId)
    this.heldBases.delete(frameId)
  }

  /** The frame's open stream closed after a write that changed its HTML, as the server's
   *  `finishStream` does: what the close writes, under the stream's writer. */
  closeStream(frameId: string, html: string): { html: string; by: string } | undefined {
    const closing = streamClosing(this, frameId, html)
    return closing?.html === undefined ? undefined : { html: closing.html, by: closing.stream.actor.name }
  }

  /** The frames a stream is open into, read in one statement. */
  streamFrameIds(): ReadonlySet<string> {
    return new Set(streamFrameIds(this.db))
  }

  private remember(frameId: string, base: string): string {
    this.heldBases.set(frameId, base)
    return base
  }

  stackedFrameIds(): readonly string[] {
    return stackedFrameIds(this.db)
  }

  /**
   * As the server's `store.wakeHtml` reads a stored document: rendered from the definitions
   * as they stand in this write, as placeholders when that fails, as stored when that fails
   * too. One difference, on purpose: the server renders a version as an operation of its own,
   * on a fresh work budget, and falls back to placeholders when that budget runs out. Here the
   * version is read on the command's own parse budget (the one `dryRun` runs the whole command
   * on), and going over it refuses the command (`ParseBudgetError`, rejecting the call). A
   * restore is one command, one transaction and one budget; placeholders written over a frame
   * because the budget ran out would be stored as the frame's design, which is worse than
   * refusing it. The storage failing refuses it too.
   */
  wakeHtml(stored: string): string {
    /* what it mints is the restore's own, as on the server (shared/frameWake.ts `ReadIds`) */
    return readStored(stored, this.components(), `canvas ${this.canvasId} version`, {
      notify: quiet,
      strict: 'budget',
      ownIds: true,
    }).html
  }
}

const quiet = () => {}

/* the actor declares the issue codes a dry run takes itself (`DryRunIssueCode`): the same list */
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const issueCodesAgree: Same<DryRunIssueCode, ComponentIssueCode> = true
void issueCodesAgree

/** The themes setting's JSON text as a list; none when it is unset or not a list of names. */
function themesOf(text: string | undefined): string[] {
  if (text === undefined) return []
  const value: unknown = JSON.parse(text)
  return Array.isArray(value) ? value.filter((theme): theme is string => typeof theme === 'string') : []
}

/** A command's settings as the server sends them, or an `InvalidCommandError` saying what is
 *  wrong: the two storage switches, the parse limits if any, the library's faces and the
 *  canvas's pages (at least one). */
export function checkCommandSettings(settings: unknown): asserts settings is CommandSettings {
  if (!isRecord(settings)) throw new InvalidCommandError('no settings')
  if (typeof settings.leanFrames !== 'boolean' || typeof settings.compactFrames !== 'boolean')
    throw new InvalidCommandError('the storage switches are not booleans')
  for (const limit of ['parseMb', 'parseMs'] as const)
    if (settings[limit] !== undefined && !Number.isFinite(settings[limit]))
      throw new InvalidCommandError(`${limit} is not a finite number`)
  const { fonts, pages } = settings
  if (!Array.isArray(fonts) || !fonts.every((font) => isRecord(font) && typeof font.family === 'string'))
    throw new InvalidCommandError('fonts is not a list of faces')
  if (!Array.isArray(pages) || !pages.length || !pages.every((page) => typeof page === 'string' && page))
    throw new InvalidCommandError('pages is not a list of page ids')
  const { componentsPage } = settings
  if (componentsPage !== undefined && (typeof componentsPage !== 'string' || !pages.includes(componentsPage)))
    throw new InvalidCommandError('componentsPage is not one of pages')
  if (settings.seed !== undefined && (typeof settings.seed !== 'string' || !settings.seed))
    throw new InvalidCommandError('seed is not a string')
  const { streams } = settings
  if (streams === undefined) return
  if (!Array.isArray(streams)) throw new InvalidCommandError('streams is not a list of streams')
  for (const stream of streams as unknown[]) {
    if (!isRecord(stream) || typeof stream.frameId !== 'string' || !stream.frameId)
      throw new InvalidCommandError('a stream names no frame')
    checkCarriedStream(stream)
  }
}

/** A dry run's command and settings as the server sends them (`CanvasActor.dryRun`): an object
 *  with a string `type` first, whatever it is, then the shape of the command of that type and
 *  the settings, or an `InvalidCommandError` before anything is read. */
export function checkDryRun(command: unknown, settings: unknown): void {
  checkCommandObject(command)
  if (TOKEN_COMMAND_TYPES.includes(command.type)) checkTokenCommand(command)
  else if (isLibraryCommand(command)) checkLibraryCommand(command)
  else {
    if (isComponentCommand(command)) checkComponentCommand(command)
    else if (STREAM_COMMAND_TYPES.includes(command.type)) checkStreamCommand(command)
    else if (isFrameMetaCommand(command)) checkFrameMetaCommand(command)
    else checkFrameHtmlCommand(command)
    /* any of these may meet a name the canvas lacks (shared/libraryCommands.ts) */
    checkLibraryFields(command)
  }
  checkCommandSettings(settings)
}
