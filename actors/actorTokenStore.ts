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

export class ActorTokenStore extends ActorCommandStore implements TokenStore {
  readonly restyled = new Map<string, RestyledFrame>()
  readonly rendered: string[] = []
  private keptChars = 0
  private overflowed = false
  /* Later passes must see rewrites from earlier passes of this command. */
  private fresh = new Map<string, string>()
  private kept: TokenState | undefined
  /* Render against the original definitions. Using renamed ones would apply chained renames or swaps twice. */
  private found: readonly ComponentDef[] | undefined
  private streaming: ReadonlySet<string> | undefined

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

  override supplies(): CanvasSupplies {
    return { tokens: this.state.tokens, themes: this.state.themes, fonts: this.commandSettings.fonts }
  }

  /** Remove the settings row when no themes remain. */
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

  get documentsLeftOut(): boolean {
    return this.overflowed
  }
}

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
