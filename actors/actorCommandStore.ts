import type { ComponentIssueCode } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { DryRunIssueCode } from './actor.ts'
import type { CustomFont } from '../shared/fonts.ts'
import {
  InvalidCommandError,
  checkCommandObject,
  checkFrameHtmlCommand,
  withCanvasSupplies,
  type CanvasSupplies,
  type FrameCommandStore,
  type WrittenHtml,
} from '../shared/frameCommands.ts'
import { isRecord } from '../shared/isRecord.ts'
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

export const THEMES_KEY = 'tokenThemes'

export interface CommandSettings extends WriteSettings {
  fonts: readonly CustomFont[]
  pages: readonly string[]
  componentsPage?: string
  /** The seed lets both hosts mint the same element IDs and part keys. */
  seed?: string
  /** When supplied, replace all actor streams with the server's snapshot. */
  streams?: readonly (CarriedStream & { frameId: string })[]
}

export interface LibraryFields {
  libraryChecked?: boolean
  library?: LibraryAttachment
}

export class ActorCommandStore
  extends ActorWriteStore
  implements FrameCommandStore, FrameMetaCommandStore, StreamStore
{
  private supplied: CanvasSupplies | undefined
  /* Avoid rewriting the entire base document on every chunk. */
  private readonly heldBases = new Map<string, string>()
  /** Collect unresolved names for the server to look up. */
  readonly needs = new Set<string>()
  /** A frame write can import definitions whose tokens must be added after the write. */
  readonly adoptedInWrites: ComponentDef[] = []
  readonly library: AttachedLibrary | undefined
  private readonly libraryChecked: boolean

  protected readonly commandSettings: CommandSettings
  protected readonly writeOptions: WriteStoreOptions
  protected readonly clock: () => number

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
   * An attached template may introduce names the server has yet to resolve. Request another lookup for those
   * names, but treat an explicitly unresolved name as unknown.
   */
  missingComponent(ref: string, adoption: LibraryAdoption, issues: ComponentIssue[]): ComponentDef | undefined {
    const named = this.library?.named(ref) ?? 'unasked'
    if (named === 'unasked') {
      if (!this.libraryChecked) this.needs.add(ref)
      return undefined
    }
    const before = adoption.added.length
    const def = takeUpNamed(this, named, adoption, issues, this.library!.origin, this.clock())
    this.tookUp(adoption.added.slice(before))
    return def
  }

  protected tookUp(defs: readonly ComponentDef[]): void {
    this.adoptedInWrites.push(...defs)
  }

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

  /** A command uses the initial token set until a library import invalidates it. */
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

  deleteFrame(frameId: string): void {
    deleteFrameRow(this.db, frameId)
    deleteStreamRow(this.db, frameId)
    this.forgetFrame(frameId)
  }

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

  closeStream(frameId: string, html: string): { html: string; by: string } | undefined {
    const closing = streamClosing(this, frameId, html)
    return closing?.html === undefined ? undefined : { html: closing.html, by: closing.stream.actor.name }
  }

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
   * A restore shares the command's parse budget. On exhaustion, abort before placeholders can become the saved
   * design.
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

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
const issueCodesAgree: Same<DryRunIssueCode, ComponentIssueCode> = true
void issueCodesAgree

function themesOf(text: string | undefined): string[] {
  if (text === undefined) return []
  const value: unknown = JSON.parse(text)
  return Array.isArray(value) ? value.filter((theme): theme is string => typeof theme === 'string') : []
}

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

export function checkDryRun(command: unknown, settings: unknown): void {
  checkCommandObject(command)
  if (TOKEN_COMMAND_TYPES.includes(command.type)) checkTokenCommand(command)
  else if (isLibraryCommand(command)) checkLibraryCommand(command)
  else {
    if (isComponentCommand(command)) checkComponentCommand(command)
    else if (STREAM_COMMAND_TYPES.includes(command.type)) checkStreamCommand(command)
    else if (isFrameMetaCommand(command)) checkFrameMetaCommand(command)
    else checkFrameHtmlCommand(command)
    checkLibraryFields(command)
  }
  checkCommandSettings(settings)
}
