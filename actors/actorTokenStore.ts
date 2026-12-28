import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { CanvasSupplies } from '../shared/frameCommands.ts'
import { annotationVersion, type FrameFields } from '../shared/frameFields.ts'
import { restingHtml } from '../shared/frameRest.ts'
import { RENDERED_ANSWER_CHARS, readStored } from '../shared/frameWake.ts'
import { deferRename } from '../shared/streamCommands.ts'
import {
  mayRestyle,
  restyledHtml,
  restylesNoFrame,
  type RestyleCause,
  type TokenRename,
  type TokenStore,
  type TokenWrite,
} from '../shared/tokenCommands.ts'
import {
  deleteCanvasSetting,
  deleteTokenRow,
  heldFrameIds,
  storedFrame,
  writeCanvasSetting,
  writeTokenRow,
  type SqlDatabase,
} from './actor-db/rows.ts'
import { ActorCommandStore, THEMES_KEY, type CommandSettings } from './actorCommandStore.ts'
import type { WriteStoreOptions } from './actorWriteStore.ts'

/**
 * A canvas actor's SQLite as the design token commands of the canvas write entry read and
 * write it (shared/tokenCommands.ts): its tokens in `design_tokens`, its themes in
 * `canvas_settings`, and the frames a token change restyles, read and written as the frame
 * commands read and write them (actors/actorCommandStore.ts). Made for one command and thrown
 * away; it opens no transaction, whoever runs the command does.
 *
 * The tokens and themes are kept here as the command changes them, by the same rules as
 * the server's store (server/canvas/store.ts `setTokens`, `renameToken`, `deleteToken`,
 * `setTokenThemes`, `renameTokenTheme`), and written through to their rows; what the canvas
 * supplies to a restyled frame is read from them as they stand. tests/actorTokenCommands.test.ts
 * holds the two stores to the same tokens, themes and frames.
 *
 * A restyle reads only the frames it could change (`mayRestyle`, on their stored text), each
 * rendered as anyone is shown it, and keeps no frame's text past its turn but what the answer
 * carries, while that fits one (`RENDERED_ANSWER_CHARS`), and what the next pass of the same
 * command reads of a frame this one wrote.
 */
export class ActorTokenStore extends ActorCommandStore implements TokenStore {
  /** the frames a restyle rewrote, each as it last left it: its documents while they fit an answer */
  readonly restyled = new Map<string, RestyledFrame>()
  /** the frames a restyle read rendered, once a read (the rest it could tell from their text it would not change) */
  readonly rendered: string[] = []
  /* the characters of the documents kept in `restyled`; past an answer's worth, none are kept */
  private keptChars = 0
  private overflowed = false
  /* the frames this command's restyle passes wrote, as memory would hold them: a later pass
     reads them here rather than render them again */
  private fresh = new Map<string, string>()
  private kept: { tokens: DesignToken[]; themes: string[] } | undefined
  /* the definitions as the command found them, kept at its first save: a rename's pass renders
     a frame at rest from these, as the server's memory holds it, and then renames it itself;
     rendered from the renamed ones, a batch that chains or swaps names would rename it twice */
  private found: readonly ComponentDef[] | undefined

  private readonly now: () => number

  constructor(
    db: SqlDatabase,
    canvasId: string,
    settings: CommandSettings,
    options: WriteStoreOptions = {},
    now: () => number = Date.now,
  ) {
    super(db, canvasId, settings, options)
    this.now = now
  }

  /** The tokens and themes as the rows held them when the command began, then as it changed them. */
  private get state() {
    if (!this.kept) {
      const { tokens, themes } = super.supplies()
      this.kept = { tokens: [...tokens].sort(byOrder), themes: [...themes] }
    }
    return this.kept
  }

  tokens(): readonly DesignToken[] {
    return this.state.tokens
  }

  themes(): readonly string[] {
    return this.state.themes
  }

  /** What the canvas supplies to a frame now: the tokens and themes as they stand. */
  override supplies(): CanvasSupplies {
    return { tokens: this.state.tokens, themes: this.state.themes, fonts: this.commandSettings.fonts }
  }

  setTokens(inputs: TokenWrite[], by: string): void {
    const now = this.now()
    const tokens = [...this.state.tokens]
    for (const input of inputs) {
      const at = tokens.findIndex((t) => t.name === input.name)
      const held = tokens[at]
      const last = tokens.reduce((max, t) => Math.max(max, t.order), 0)
      const token = tokenOf({
        name: input.name,
        type: input.type,
        value: input.value,
        themes: input.themes,
        description: input.description,
        order: input.order ?? (held ? held.order : last + 1),
        updatedAt: now,
        updatedBy: by,
      })
      if (held) tokens[at] = token
      else tokens.push(token)
      this.writeToken(token)
    }
    this.state.tokens = tokens.sort(byOrder)
  }

  renameToken(name: string, newName: string, by: string): void {
    const at = this.state.tokens.findIndex((t) => t.name === name)
    const held = this.state.tokens[at]
    if (!held) return
    const token = { ...held, name: newName, updatedAt: this.now(), updatedBy: by }
    this.state.tokens = this.state.tokens.map((t, i) => (i === at ? token : t))
    deleteTokenRow(this.db, name)
    this.writeToken(token)
  }

  deleteToken(name: string): void {
    if (!this.state.tokens.some((t) => t.name === name)) return
    this.state.tokens = this.state.tokens.filter((t) => t.name !== name)
    deleteTokenRow(this.db, name)
  }

  setThemes(themes: string[], by: string): void {
    const now = this.now()
    this.state.themes = [...themes]
    this.state.tokens = this.state.tokens.map((token) => {
      if (!token.themes) return token
      const kept = Object.fromEntries(Object.entries(token.themes).filter(([theme]) => themes.includes(theme)))
      if (Object.keys(kept).length === Object.keys(token.themes).length) return token
      return this.writeToken(tokenOf({ ...token, themes: kept, updatedAt: now, updatedBy: by }))
    })
    this.writeThemes()
  }

  renameTheme(from: string, to: string, by: string): void {
    if (!this.state.themes.includes(from)) return
    const now = this.now()
    this.state.themes = this.state.themes.map((theme) => (theme === from ? to : theme))
    this.state.tokens = this.state.tokens.map((token) => {
      if (!token.themes || !(from in token.themes)) return token
      const { [from]: moved, ...rest } = token.themes
      const themes = { ...rest, ...(moved === undefined ? {} : { [to]: moved }) }
      return this.writeToken({ ...token, themes, updatedAt: now, updatedBy: by })
    })
    this.writeThemes()
  }

  /** Every frame the change restyles, rewritten as an annotation: its HTML and its version
   *  move, its sign-off stands. A frame is read as the server's memory holds it, rendered with
   *  a reference that cannot be rendered as a placeholder (which its stored form keeps as the
   *  reference); only the parse budget refuses the command. */
  restyleFrames(cause: RestyleCause): number {
    const components = this.components()
    const source = { components, supplies: this.supplies(), leanFrames: this.leanFrames }
    if (restylesNoFrame(cause, source.supplies, source.leanFrames)) return 0
    const steps = 'renames' in cause ? cause.renames : []
    const renames = steps.map((step) => step.rename)
    const renderedFrom = steps.length ? (this.found ?? components) : components
    let changed = 0
    const streaming = this.streamFrameIds()
    for (const id of heldFrameIds(this.db)) {
      /* a frame being streamed into takes its block, and any rename, when the stream closes */
      if (streaming.has(id)) {
        deferRename(this, id, renames)
        continue
      }
      const html = this.fresh.get(id) ?? this.shown(id, renames, source.supplies, renderedFrom)
      if (html === undefined) continue
      const next = restyledHtml(html, steps, source)
      const before = next === null ? undefined : this.frame(id)
      if (next === null || !before) continue
      /* an annotation, as the server's restyle writes it: the version a step on, the author kept */
      const frame = { ...before, updatedAt: annotationVersion(before.updatedAt) }
      const stored = this.compactFrames ? restingHtml(next, components) : next
      this.updateFrame(frame, { html: next, stored })
      this.keep(frame, next, stored)
      this.fresh.set(id, next)
      changed++
    }
    return changed
  }

  override saveComponent(def: ComponentDef): void {
    this.found ??= [...this.components()]
    super.saveComponent(def)
  }

  /** A frame as memory would hold it, rendered from these definitions, or undefined when it is
   *  not held or its text says the restyle could not change it (then it is not rendered). */
  private shown(
    id: string,
    renames: readonly TokenRename[],
    supplies: CanvasSupplies,
    definitions: readonly ComponentDef[],
  ): string | undefined {
    const held = storedFrame(this.db, id)
    if (!held || !mayRestyle(held.html, renames, supplies)) return undefined
    this.rendered.push(id)
    return readStored(held.html, definitions, `canvas ${this.canvasId} frame ${id}`, {
      notify: quiet,
      strict: 'budget',
    }).html
  }

  /** A rewritten frame for the answer: its documents while all of them fit one, else sizes alone. */
  private keep(frame: FrameFields, html: string, stored: string) {
    const previous = this.restyled.get(frame.id)
    if (previous?.html !== undefined) this.keptChars -= previous.html.length + (previous.stored?.length ?? 0)
    this.keptChars += html.length + stored.length
    if (!this.overflowed && this.keptChars > RENDERED_ANSWER_CHARS) {
      this.overflowed = true
      for (const [id, entry] of this.restyled) this.restyled.set(id, sizesOf(entry))
    }
    const entry = { frame, htmlLength: html.length, storedLength: stored.length, html, stored }
    this.restyled.set(frame.id, this.overflowed ? sizesOf(entry) : entry)
  }

  /** Were any rewritten frames' documents left out of `restyled` for size? */
  get documentsLeftOut(): boolean {
    return this.overflowed
  }

  private writeToken(token: DesignToken): DesignToken {
    writeTokenRow(this.db, { name: token.name, order: token.order, updatedAt: token.updatedAt, token: { ...token } })
    return token
  }

  /** The theme list as the server's content flush leaves it (server/canvas/actor/actorContent.ts): the
   *  setting's row, and no row for none. */
  private writeThemes() {
    if (this.state.themes.length) writeCanvasSetting(this.db, THEMES_KEY, [...this.state.themes])
    else deleteCanvasSetting(this.db, THEMES_KEY)
  }
}

/** The canvas's order: by `order`, then by name. */
function byOrder(a: DesignToken, b: DesignToken): number {
  return a.order - b.order || a.name.localeCompare(b.name)
}

/** A token as the server's store keeps one: no empty theme values, no empty description. */
function tokenOf(token: DesignToken): DesignToken {
  const { themes, description, ...rest } = token
  return {
    ...rest,
    ...(themes && Object.keys(themes).length ? { themes } : {}),
    ...(description ? { description } : {}),
  }
}

/** A frame a restyle rewrote: its fields, and its documents' sizes, and themselves unless left out. */
export interface RestyledFrame {
  frame: FrameFields
  htmlLength: number
  storedLength: number
  html?: string
  stored?: string
}

function sizesOf({ frame, htmlLength, storedLength }: RestyledFrame): RestyledFrame {
  return { frame, htmlLength, storedLength }
}

const quiet = () => {}
