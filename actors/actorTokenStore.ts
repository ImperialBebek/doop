import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { CanvasSupplies } from '../shared/frameCommands.ts'
import { annotatedFields, type FrameFields } from '../shared/frameFields.ts'
import { restingHtml } from '../shared/frameRest.ts'
import { RENDERED_ANSWER_CHARS, readStored } from '../shared/frameWake.ts'
import { deferRename } from '../shared/streamCommands.ts'
import {
  mayRestyle,
  restyledHtml,
  type RestylePass,
  type RestyleSource,
  type TokenRename,
  type TokenStore,
} from '../shared/tokenCommands.ts'
import { byTokenOrder, tokenChanges, type TokenState } from '../shared/tokenState.ts'
import {
  deleteCanvasSetting,
  deleteTokenRow,
  heldFrameIds,
  storedFrame,
  writeCanvasSetting,
  writeTokenRow,
} from './actor-db/rows.ts'
import { ActorCommandStore, THEMES_KEY } from './actorCommandStore.ts'

/**
 * A canvas actor's SQLite as the design token commands of the canvas write entry read and
 * write it (shared/tokenCommands.ts): its tokens in `design_tokens`, its themes in
 * `canvas_settings`, and the frames a token change restyles, read and written as the frame
 * commands read and write them (actors/actorCommandStore.ts). Made for one command and thrown
 * away; it opens no transaction, whoever runs the command does.
 *
 * The tokens and themes the command leaves are kept here and written to the rows that differ;
 * what the canvas supplies to a restyled frame is read from them as they stand.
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
  private kept: TokenState | undefined
  /* the definitions as the command found them, kept at its first save: a rename's pass renders
     a frame at rest from these, as the server's memory holds it, and then renames it itself;
     rendered from the renamed ones, a batch that chains or swaps names would rename it twice */
  private found: readonly ComponentDef[] | undefined
  /* the frames being streamed into, asked for once a command */
  private streaming: ReadonlySet<string> | undefined

  /** The tokens and themes as the rows held them when the command began, then as it changed them. */
  private get state(): TokenState {
    if (!this.kept) {
      const { tokens, themes } = super.supplies()
      this.kept = { tokens: [...tokens].sort(byTokenOrder), themes }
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

  /** No themes is no row, as the server's content flush leaves it (server/canvas/actor/actorContent.ts). */
  keepTokens(tokens: readonly DesignToken[], themes: readonly string[]): void {
    const changes = tokenChanges(this.state, { tokens, themes })
    for (const name of changes.removed) deleteTokenRow(this.db, name)
    for (const token of changes.written)
      writeTokenRow(this.db, { name: token.name, order: token.order, updatedAt: token.updatedAt, token: { ...token } })
    if (changes.themes && themes.length) writeCanvasSetting(this.db, THEMES_KEY, [...themes])
    else if (changes.themes) deleteCanvasSetting(this.db, THEMES_KEY)
    this.kept = { tokens, themes }
  }

  restyleSource(): RestyleSource {
    return { components: this.components(), supplies: this.supplies(), leanFrames: this.leanFrames }
  }

  framesFor(): readonly string[] {
    return heldFrameIds(this.db)
  }

  deferRename(id: string, renames: readonly TokenRename[]): boolean {
    this.streaming ??= this.streamFrameIds()
    return this.streaming.has(id) && deferRename(this, id, renames)
  }

  /** A frame is read as the server's memory holds it, rendered with a reference that cannot be
   *  rendered as a placeholder (which its stored form keeps as the reference); only the parse
   *  budget refuses the command. */
  htmlAfter(id: string, pass: RestylePass): string | null {
    const html = this.fresh.get(id) ?? this.shown(id, pass)
    return html === undefined ? null : restyledHtml(html, pass.steps, pass.source)
  }

  annotateFrame(id: string, html: string): void {
    const before = this.frame(id)
    if (!before) return
    const frame = annotatedFields(before)
    const stored = this.compactFrames ? restingHtml(html, this.components()) : html
    this.updateFrame(frame, { html, stored })
    this.keep(frame, html, stored)
    this.fresh.set(id, html)
  }

  override saveComponent(def: ComponentDef): void {
    this.found ??= [...this.components()]
    super.saveComponent(def)
  }

  /** A frame as memory would hold it, or undefined when it is not held or its text says the
   *  restyle could not change it (then it is not rendered). */
  private shown(id: string, { steps, source }: RestylePass): string | undefined {
    const held = storedFrame(this.db, id)
    const renames = steps.map((step) => step.rename)
    if (!held || !mayRestyle(held.html, renames, source.supplies)) return undefined
    this.rendered.push(id)
    const definitions = renames.length ? (this.found ?? source.components) : source.components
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
