import { isDeleted, isHollow, renderRevOf, type ComponentDef } from './components.ts'
import {
  MAX_TOKENS,
  MAX_TOKEN_DESCRIPTION,
  MAX_TOKEN_THEMES,
  aliasOf,
  isThemeName,
  isTokenName,
  isTokenType,
  normalizeTokenName,
  normalizeTokenValue,
  renameThemeAttrs,
  resolveToken,
  tokenReaders,
  type DesignToken,
  type TokenEdit,
  type TokenResult,
} from './designTokens.ts'
import {
  InvalidCommandError,
  checkCommandObject,
  composeWithSupplies,
  isRecord,
  type CanvasSupplies,
} from './frameCommands.ts'
import { sameSource, storedForm } from './frameCompose.ts'
import { usesFamily } from './fonts.ts'
import { bumpRevision } from './framePipeline.ts'
import { INSTANCE_MARK } from './frameWake.ts'
import { TokenDraft, type TokenWrite } from './tokenState.ts'
import { WEB_FONTS } from './webFonts.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

/**
 * The design token commands of the canvas write entry (server/canvas/canvasWrites.ts:
 * `create-tokens`, `set-tokens`, `set-token-themes`), over a store any host that keeps a
 * canvas implements: what each command checks, in which order, what the canvas's tokens and
 * themes become (shared/tokenState.ts) and which frames it restyles. The server runs them over
 * its memory (server/canvas/actions/tokens.ts, which tells the room and the activity feed), a canvas
 * actor over its rows (actors/actorTokenStore.ts).
 *
 * A token's value is not in a frame where frames are stored lean (it is composed in where
 * the frame is rendered, shared/frameCompose.ts), so a value change writes a frame only when
 * its source changes (a font face that comes or goes). A rename of a token or a theme
 * rewrites the frames naming it (`var(--old)`, `data-doop-theme`), as an annotation: the
 * store keeps sign-off and files no version. It reaches the canvas's own component
 * definitions first (`renameInComponents`), since their markup and rules are composed into
 * every frame using them: each one naming it gets a revision with the new name, and the
 * instances marked with its old revision are marked with the new one as their frames are
 * rewritten, so the renamed markup is never read as an override.
 */

/** A token or theme renamed: what the frames naming it are rewritten for. */
export type TokenRename = { kind: 'token' | 'theme'; from: string; to: string }

/** A component a rename gave a new revision whose markup moved: its instances marked `from`
 *  render as it does now once their own markup is renamed, so they are marked `to`. */
export type MarkAdvance = { id: string; from: number; to: number }

/** One rename of a write, with the instance marks it moved (`renameInComponents`). */
export type RenameStep = { rename: TokenRename; marks: readonly MarkAdvance[] }

/** What a restyle is for: the renames of tokens or themes one write made, in order, applied to
 *  each frame in one pass; or the token values a write set while renaming nothing, each theme's
 *  value included. */
export type RestyleCause = { renames: readonly RenameStep[] } | { values: readonly string[] }

/** One pass a token write makes over the canvas's frames: the renames, and what the frames are
 *  composed from after them. */
export interface RestylePass {
  steps: readonly RenameStep[]
  source: RestyleSource
}

/** What the token commands read and write of one canvas. Synchronous. */
export interface TokenStore {
  /** the canvas's tokens, in its order */
  tokens(): readonly DesignToken[]
  /** the canvas's token themes, in order */
  themes(): readonly string[]
  /** keep these in place of the canvas's (shared/tokenState.ts `tokenChanges`: what that writes) */
  keepTokens(tokens: readonly DesignToken[], themes: readonly string[]): void
  /** every definition the canvas has, deleted ones too, as it stands now */
  components(): readonly ComponentDef[]
  /** keep this definition in place of the one with its id (a new revision: `bumpRevision`),
   *  setting its `renderRev` as every save does (shared/components.ts `markRenderRev`) */
  saveComponent(def: ComponentDef): void
  /** what the canvas's frames are composed from, as it stands now */
  restyleSource(): RestyleSource
  /** a pass over the canvas's frames begins: their ids */
  framesFor(pass: RestylePass): readonly string[]
  /** a frame being streamed into takes the change, and any rename, when its stream closes
   *  (shared/streamCommands.ts `deferRename`); whether it is one */
  deferRename(frameId: string, renames: readonly TokenRename[]): boolean
  /** the frame's HTML after the pass, null where the pass leaves it (`restyledFrame`) */
  htmlAfter(frameId: string, pass: RestylePass): string | null
  /** keep the frame's new HTML as an annotation: its author and its sign-off stand, and no
   *  version is filed */
  annotateFrame(frameId: string, html: string): void
}

/** The token commands as a host takes them; `by` is the writer's name. Entries arrive as an
 *  agent or the panel sent them, and are checked here. */
export type TokenCommand =
  | { type: 'create-tokens'; tokens: unknown[]; by: string }
  | { type: 'set-tokens'; edits: TokenEdit[]; by: string }
  | { type: 'set-token-themes'; themes: unknown; renames?: unknown; by: string }

/** What a create or set batch came to: one result per entry, errors in-band, and how many
 *  frames were restyled. */
interface TokenBatch {
  results: TokenResult[]
  restyled: number
}

/** What a theme list came to: the list as kept, whether anything changed, and how many
 *  frames were restyled. */
interface ThemesOutcome {
  themes: readonly string[]
  changed: boolean
  restyled: number
}

/** A theme list (or its renames) that `setTokenThemesIn` refuses as asked: the caller's answer
 *  is "invalid themes" with this message. Anything else it throws is not a refusal of the list. */
export class TokenThemesError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TokenThemesError'
  }
}

/* ------------------------------------------------------------------ */
/* Renames in frames                                                   */
/* ------------------------------------------------------------------ */

/** Every `var(--from …)` reference to a token, renamed. */
function renameTokenRefs(html: string, from: string, to: string): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return html.replace(new RegExp(`var\\(\\s*${escaped}(?=\\s*[,)])`, 'g'), `var(${to}`)
}

export function applyRename(html: string, rename: TokenRename): string {
  return rename.kind === 'token'
    ? renameTokenRefs(html, rename.from, rename.to)
    : renameThemeAttrs(html, rename.from, rename.to)
}

/** Does a rename on this canvas reach this definition? Its own active ones with markup: a
 *  linked library definition is changed on its library canvas, a deleted one is frozen. */
function followsRenames(def: ComponentDef): boolean {
  return !def.source?.library && !isDeleted(def) && !isHollow(def)
}

/** A definition's markup and rules with the rename applied, or null when it names neither. */
function renamedContent(
  def: ComponentDef,
  rename: TokenRename,
): Pick<ComponentDef, 'template' | 'css' | 'rawCss' | 'head'> | null {
  const template = applyRename(def.template, rename)
  const css = applyRename(def.css, rename)
  const rawCss = applyRename(def.rawCss, rename)
  const head = def.head.map((tag) => applyRename(tag, rename))
  const same =
    template === def.template &&
    css === def.css &&
    rawCss === def.rawCss &&
    head.every((tag, at) => tag === def.head[at])
  return same ? null : { template, css, rawCss, head }
}

/**
 * Every definition of the canvas the rename reaches (`followsRenames`) that names the old
 * name, saved as a new revision with the new one, before any frame is rewritten. Returns the
 * instance marks to move: a revision that changed the markup (`renderRev`, which the save
 * decides) leaves the instances marked with the old one behind, and their frames' markup is
 * renamed alike, so they are marked with the new one rather than read against the old.
 */
export function renameInComponents(
  store: Pick<TokenStore, 'components' | 'saveComponent'>,
  rename: TokenRename,
  by: string,
): MarkAdvance[] {
  const marks: MarkAdvance[] = []
  for (const def of [...store.components()]) {
    if (!followsRenames(def)) continue
    const content = renamedContent(def, rename)
    if (!content) continue
    const next: ComponentDef = { ...bumpRevision(def, by), ...content }
    store.saveComponent(next)
    const [from, to] = [renderRevOf(def), renderRevOf(next)]
    if (from !== to) marks.push({ id: def.id, from, to })
  }
  return marks
}

/** Instances marked with a revision a rename moved past (`renameInComponents`), marked with
 *  the one it moved to. */
function advanceInstanceMarks(html: string, marks: readonly MarkAdvance[]): string {
  if (!marks.length) return html
  return html.replace(INSTANCE_MARK, (mark: string, id: string, rev: string) => {
    const moved = marks.find((candidate) => candidate.id === id && candidate.from === Number(rev))
    return moved ? mark.replace(/"\d+"$/, `"${moved.to}"`) : mark
  })
}

/** What a frame's restyle reads of its canvas: the definitions, what the canvas supplies to
 *  every frame, and whether frames are stored lean (the server's `DOOP_LEAN_FRAME_STORAGE`). */
export interface RestyleSource {
  components: readonly ComponentDef[]
  supplies: CanvasSupplies
  leanFrames: boolean
}

/** The frame's HTML with each rename applied in turn, and the instance marks each moved advanced. */
function renamedHtml(html: string, renames: readonly RenameStep[]): string {
  return renames.reduce((renamed, { rename, marks }) => advanceInstanceMarks(applyRename(renamed, rename), marks), html)
}

/**
 * A frame's HTML (as memory holds it) after a token change, or null when storing it would
 * change nothing: the renames applied (and the instance marks they moved advanced), composed with
 * the components' stylesheets and what the canvas supplies (`composeWithSupplies`), and brought
 * to its stored form (`storedForm`); a frame still holding blocks from before lean storage is
 * unchanged when its source is (`sameSource`). The same rule as every server write's
 * (server/canvas/frames/frameCompose.ts).
 */
export function restyledHtml(html: string, renames: readonly RenameStep[], source: RestyleSource): string | null {
  const { components, supplies, leanFrames } = source
  const renamed = renamedHtml(html, renames)
  const next = storedForm(composeWithSupplies(renamed, components, supplies), components, leanFrames)
  return sameSource(next, html, components, leanFrames) ? null : next
}

/** A frame's HTML (as memory holds it) after a pass, or null where the pass leaves it. */
export function restyledFrame(html: string, { steps, source }: RestylePass): string | null {
  const renames = steps.map((step) => step.rename)
  return mayRestyle(html, renames, source.supplies) ? restyledHtml(html, steps, source) : null
}

/** What in a frame's text anything `restyledHtml` composes in or strips out is keyed on:
 *  a token reference, a component reference, placeholder, instance or main (whose stylesheet
 *  names tokens and families), and the blocks the canvas supplies (component stylesheets and
 *  head tags, the token block, the hosted fonts' link). */
const RESTYLE_MARKERS = [
  'var(',
  '<doop-use',
  DOOP_ATTR.lostUse,
  DOOP_ATTR.instance,
  DOOP_ATTR.component,
  DOOP_ATTR.tokens,
  DOOP_ATTR.webfonts,
]

/**
 * Could `restyledHtml` change this frame? A cheap test on its text, at rest or as memory holds
 * it, that is never narrower than the rule: false only where `restyledHtml` gives null. With
 * none of the markers above, a frame names no token and no component, so nothing is composed
 * in but fonts and nothing is stripped out; a rename needs an old name in the text; and a
 * font face or link is added only for a family the text names (shared/fonts.ts `usesFamily`:
 * its words, whatever their case, apart by any run of whitespace). A frame at rest with
 * neither a `<doop-use`, a placeholder nor an instance needs no waking, so its stored text is
 * the text memory holds.
 */
export function mayRestyle(text: string, renames: readonly TokenRename[], supplies: CanvasSupplies): boolean {
  if (RESTYLE_MARKERS.some((marker) => text.includes(marker))) return true
  if (renames.some((rename) => text.includes(rename.from))) return true
  const flat = text.toLowerCase().replace(/\s+/g, ' ')
  return [...supplies.fonts, ...WEB_FONTS].some((font) => flat.includes(familyWords(font.family)))
}

/** The values a token write sets: its default and each theme's. */
function valuesOf(token: Pick<TokenWrite, 'value' | 'themes'>): string[] {
  return [token.value, ...Object.values(token.themes ?? {})]
}

/** The values, with those of every token they reach through `var()`, whole aliases and
 *  references inside an expression alike, each theme's included. */
function reachedValues(values: readonly string[], tokens: readonly DesignToken[]): string[] {
  const reached = [...values]
  const seen = new Set<string>()
  for (let at = 0; at < reached.length; at++) {
    for (const [, name = ''] of reached[at]!.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (seen.has(name)) continue
      seen.add(name)
      const token = tokens.find((t) => t.name === name)
      if (token) reached.push(...valuesOf(token))
    }
  }
  return reached
}

/**
 * Can a restyle for this cause leave every frame as it is without reading one? Where frames
 * are stored lean, the token block is composed in on the way out and never stored, so a write
 * that renames nothing changes a frame only through a font: the @font-face rules and the
 * hosted-font link for a family the composed document names stay in the frame
 * (shared/fonts.ts, shared/webFonts.ts), and both only ever add. A write whose values (and the
 * values they alias) name no family the canvas can load adds none, so no frame changes. Other
 * drift a full pass would mend in passing (a font uploaded since a frame was written) waits for
 * that frame's own next write, as it would on a canvas that changed no token.
 */
export function restylesNoFrame(cause: RestyleCause, supplies: CanvasSupplies, leanFrames: boolean): boolean {
  if (!leanFrames || 'renames' in cause) return false
  if (!cause.values.length) return true
  const declarations = reachedValues(cause.values, supplies.tokens)
    .map((value) => `--value: ${value};`)
    .join('\n')
  return ![...supplies.fonts, ...WEB_FONTS].some((font) => usesFamily(declarations, font.family))
}

function familyWords(family: string): string {
  return family.trim().toLowerCase().split(/\s+/).join(' ')
}

/** Rewrite every frame whose source the change moves; how many it rewrote. */
function restyleFrames(store: TokenStore, cause: RestyleCause): number {
  const source = store.restyleSource()
  if (restylesNoFrame(cause, source.supplies, source.leanFrames)) return 0
  const pass: RestylePass = { steps: 'renames' in cause ? cause.renames : [], source }
  const renames = pass.steps.map((step) => step.rename)
  let rewritten = 0
  for (const frameId of store.framesFor(pass)) {
    if (store.deferRename(frameId, renames)) continue
    const html = store.htmlAfter(frameId, pass)
    if (html === null) continue
    store.annotateFrame(frameId, html)
    rewritten++
  }
  return rewritten
}

/* ------------------------------------------------------------------ */
/* Checks                                                              */
/* ------------------------------------------------------------------ */

function tokenError(name: string, message: string): TokenResult {
  return { name, result: 'error', message }
}

/** Why a value cannot be written, or null when it can: the literal is one
 *  clean declaration, an alias names a token that exists (in the canvas or
 *  earlier in the same batch) and does not loop back. */
function valueProblem(
  tokens: readonly DesignToken[],
  name: string,
  value: string,
  themes: Record<string, string> = {},
): string | null {
  for (const candidate of [value, ...Object.values(themes)]) {
    const target = aliasOf(candidate)
    if (!target) continue
    if (target === name) return 'a token cannot alias itself'
    if (!tokens.some((t) => t.name === target)) return `aliases ${target}, which does not exist — create it first`
  }
  const probe: DesignToken[] = [
    ...tokens.filter((t) => t.name !== name),
    { name, type: 'color', value, themes, order: 0, updatedAt: 0, updatedBy: '' },
  ]
  /* a chain is followed per theme, each token under its value there */
  const every = new Set<string | undefined>([undefined])
  for (const token of probe) for (const theme of Object.keys(token.themes ?? {})) every.add(theme)
  for (const theme of every) {
    if (resolveToken(probe, name, theme) === null)
      return theme ? `aliasing would loop in ${theme}` : 'aliasing would loop'
  }
  return null
}

/** The theme values of an input, normalized: null when one is unusable or
 *  the theme name is not one, undefined when none were given. A null entry
 *  (an edit) removes that theme's value. */
function cleanThemes(
  value: unknown,
): { themes: Record<string, string>; removed: string[] } | undefined | { error: string } {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'themes must be an object' }
  const themes: Record<string, string> = {}
  const removed: string[] = []
  for (const [theme, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!isThemeName(theme)) return { error: `invalid theme name “${theme}” — use a lowercase slug like "dark"` }
    if (raw === null) {
      removed.push(theme)
      continue
    }
    const text = normalizeTokenValue(raw)
    if (text === null) return { error: `invalid value for theme ${theme} — one CSS value, no semicolons or braces` }
    themes[theme] = text
  }
  return { themes, removed }
}

/** Declare any theme a token names that the canvas does not have yet. */
function declareThemes(draft: TokenDraft, themes: Record<string, string>): string | null {
  const known = draft.themes
  const fresh = Object.keys(themes).filter((theme) => !known.includes(theme))
  if (!fresh.length) return null
  if (known.length + fresh.length > MAX_TOKEN_THEMES) return `a canvas has at most ${MAX_TOKEN_THEMES} token themes`
  draft.setThemes([...known, ...fresh])
  return null
}

function cleanDescription(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string') return null
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > MAX_TOKEN_DESCRIPTION ? null : text
}

/* ------------------------------------------------------------------ */
/* The commands                                                        */
/* ------------------------------------------------------------------ */

const draftOf = (store: TokenStore, by: string, now: number) =>
  new TokenDraft({ tokens: store.tokens(), themes: store.themes() }, by, now)

/** Add tokens; one result per entry, errors in-band so a batch with one bad entry still
 *  lands the rest. Frames that already name a new token (a recreate, an agent that wrote
 *  `var()` first) are restyled. */
export function createTokensIn(store: TokenStore, inputs: readonly unknown[], by: string, now: number): TokenBatch {
  const results: TokenResult[] = []
  const draft = draftOf(store, by, now)
  /* every value this batch sets, each theme's included: what a font could come from */
  const written: string[] = []
  for (const raw of inputs) {
    const input = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const name = normalizeTokenName(input.name)
    if (!isTokenName(name)) {
      results.push(tokenError(name || '?', `invalid name “${name}” — letters, digits, hyphens and underscores only`))
      continue
    }
    if (!isTokenType(input.type)) {
      results.push(tokenError(name, `unknown token type “${String(input.type)}”`))
      continue
    }
    const value = normalizeTokenValue(input.value)
    if (value === null) {
      results.push(tokenError(name, 'invalid value — one CSS value, no semicolons or braces'))
      continue
    }
    const description = cleanDescription(input.description)
    if (description === null) {
      results.push(tokenError(name, `description must be text under ${MAX_TOKEN_DESCRIPTION} characters`))
      continue
    }
    if (draft.tokens.some((t) => t.name === name)) {
      results.push(tokenError(name, 'a token with this name already exists — change it with set_tokens'))
      continue
    }
    if (draft.tokens.length >= MAX_TOKENS) {
      results.push(tokenError(name, `this canvas already has ${MAX_TOKENS} tokens`))
      continue
    }
    const cleaned = cleanThemes(input.themes)
    if (cleaned && 'error' in cleaned) {
      results.push(tokenError(name, cleaned.error))
      continue
    }
    const themes = cleaned?.themes ?? {}
    const problem = valueProblem(draft.tokens, name, value, themes)
    if (problem) {
      results.push(tokenError(name, problem))
      continue
    }
    const declared = declareThemes(draft, themes)
    if (declared) {
      results.push(tokenError(name, declared))
      continue
    }
    const token = { name, type: input.type, value, themes, description }
    draft.set([token])
    written.push(...valuesOf(token))
    results.push({ name, result: 'created' })
  }
  if (!results.some(landed)) return { results, restyled: 0 }
  store.keepTokens(draft.tokens, draft.themes)
  return { results, restyled: restyleFrames(store, { values: written }) }
}

/** Did this entry of a batch write anything? */
const landed = ({ result }: TokenResult) => result !== 'error'

/** Change, rename or delete tokens by name, in order; one result per entry. Every frame
 *  naming a renamed token is rewritten, and every frame restyled, before this returns. */
function setTokensIn(store: TokenStore, edits: readonly TokenEdit[], by: string, now: number): TokenBatch {
  const results: TokenResult[] = []
  const draft = draftOf(store, by, now)
  const renames: TokenRename[] = []
  const written: string[] = []
  for (const edit of edits) {
    const { tokens } = draft
    const name = normalizeTokenName(edit.name)
    const token = tokens.find((t) => t.name === name)
    if (!token) {
      results.push(tokenError(name || '?', `no token named “${name}”`))
      continue
    }
    if (edit.delete) {
      const dependant = tokens.find(
        (t) => aliasOf(t.value) === name || Object.values(t.themes ?? {}).some((v) => aliasOf(v) === name),
      )
      if (dependant) {
        results.push(tokenError(name, `${dependant.name} aliases it — change that token first`))
        continue
      }
      draft.delete(name)
      results.push({ name, result: 'deleted' })
      continue
    }
    const type = edit.type === undefined ? token.type : edit.type
    if (!isTokenType(type)) {
      results.push(tokenError(name, `unknown token type “${String(edit.type)}”`))
      continue
    }
    const value = edit.value === undefined ? token.value : normalizeTokenValue(edit.value)
    if (value === null) {
      results.push(tokenError(name, 'invalid value — one CSS value, no semicolons or braces'))
      continue
    }
    const description = cleanDescription(edit.description)
    if (description === null) {
      results.push(tokenError(name, `description must be text under ${MAX_TOKEN_DESCRIPTION} characters`))
      continue
    }
    const cleaned = cleanThemes(edit.themes)
    if (cleaned && 'error' in cleaned) {
      results.push(tokenError(name, cleaned.error))
      continue
    }
    const themes = { ...token.themes, ...cleaned?.themes }
    for (const theme of cleaned?.removed ?? []) delete themes[theme]
    const problem = valueProblem(tokens, name, value, themes)
    if (problem) {
      results.push(tokenError(name, problem))
      continue
    }
    /* every check before any write: a refused edit changes nothing */
    let newName = name
    if (edit.newName !== undefined && normalizeTokenName(edit.newName) !== name) {
      newName = normalizeTokenName(edit.newName)
      if (!isTokenName(newName)) {
        results.push(tokenError(name, `invalid name “${newName}” — letters, digits, hyphens and underscores only`))
        continue
      }
      if (tokens.some((t) => t.name === newName)) {
        results.push(tokenError(name, `a token named ${newName} already exists`))
        continue
      }
    }
    const declared = declareThemes(draft, themes)
    if (declared) {
      results.push(tokenError(name, declared))
      continue
    }
    if (newName !== name) {
      draft.rename(name, newName)
      /* every var() reference to the old name in another token's values
         follows it, whole-value aliases and references inside expressions alike */
      const referencing = tokenReaders(draft.tokens, name).map((t) => ({
        name: t.name,
        type: t.type,
        value: renameTokenRefs(t.value, name, newName),
        themes: Object.fromEntries(
          Object.entries(t.themes ?? {}).map(([theme, v]) => [theme, renameTokenRefs(v, name, newName)]),
        ),
        description: t.description,
      }))
      draft.set(referencing)
      written.push(...referencing.flatMap(valuesOf))
      renames.push({ kind: 'token', from: name, to: newName })
    }
    draft.set([
      {
        name: newName,
        type,
        value,
        themes,
        description: description === undefined ? token.description : description,
        ...(typeof edit.order === 'number' && Number.isFinite(edit.order) ? { order: edit.order } : {}),
      },
    ])
    written.push(...valuesOf({ value, themes }))
    results.push({ name: newName, result: 'updated' })
  }
  if (!results.some(landed)) return { results, restyled: 0 }
  store.keepTokens(draft.tokens, draft.themes)
  if (!renames.length) return { results, restyled: restyleFrames(store, { values: written }) }
  /* every rename of the batch in one pass over the frames, however many there are; it composes
     each frame with the tokens as the batch leaves them, so the values it set need no pass of
     their own (a frame it could change by a value it reads too: `mayRestyle` with renames is
     never narrower than without) */
  const steps = renames.map((rename) => ({ rename, marks: renameInComponents(store, rename, by) }))
  return { results, restyled: restyleFrames(store, { renames: steps }) }
}

/** Replace the canvas's token themes (order included), after renaming those in `renames`: a
 *  theme that leaves takes its values with it, and every frame is restyled. Throws
 *  `TokenThemesError` on a bad list: every check is against the draft, before anything is written. */
function setTokenThemesIn(
  store: TokenStore,
  themes: unknown,
  renames: unknown,
  by: string,
  now: number,
): ThemesOutcome {
  if (!Array.isArray(themes)) throw new TokenThemesError('themes must be an array of names')
  if (!Array.isArray(renames)) throw new TokenThemesError('renames must be an array of { from, to }')
  const draft = draftOf(store, by, now)
  const moves: TokenRename[] = []
  for (const raw of renames as unknown[]) {
    const entry = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {}
    const from = typeof entry.from === 'string' ? entry.from.trim().toLowerCase() : ''
    const to = typeof entry.to === 'string' ? entry.to.trim().toLowerCase() : ''
    if (!isThemeName(to))
      throw new TokenThemesError(`invalid theme name “${String(entry.to)}” — use a lowercase slug like "dark"`)
    if (from === to) continue
    if (!draft.themes.includes(from)) throw new TokenThemesError(`no theme named “${from}”`)
    if (draft.themes.includes(to)) throw new TokenThemesError(`a theme named “${to}” already exists`)
    draft.renameTheme(from, to)
    moves.push({ kind: 'theme', from, to })
  }
  const names: string[] = []
  for (const raw of themes as unknown[]) {
    const theme = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    if (!isThemeName(theme))
      throw new TokenThemesError(`invalid theme name “${String(raw)}” — use a lowercase slug like "dark"`)
    if (!names.includes(theme)) names.push(theme)
  }
  if (names.length > MAX_TOKEN_THEMES)
    throw new TokenThemesError(`a canvas has at most ${MAX_TOKEN_THEMES} token themes`)
  const same = draft.themes.length === names.length && draft.themes.every((theme, i) => theme === names[i])
  if (same && !moves.length) return { themes: names, changed: false, restyled: 0 }

  let restyled = 0
  if (moves.length) {
    store.keepTokens(draft.tokens, draft.themes)
    const steps = moves.map((rename) => ({ rename, marks: renameInComponents(store, rename, by) }))
    restyled += restyleFrames(store, { renames: steps })
  }
  draft.setThemes(names)
  store.keepTokens(draft.tokens, draft.themes)
  /* a theme that leaves takes values out of the token block, and nothing else changes */
  restyled += restyleFrames(store, { values: [] })
  return { themes: names, changed: true, restyled }
}

/** What a token command came to. */
export type TokenCommandOutcome =
  | ({ ok: true; type: 'create-tokens' | 'set-tokens' } & TokenBatch)
  | ({ ok: true; type: 'set-token-themes' } & ThemesOutcome)
  /** the theme list was refused, nothing written */
  | { ok: false; themes: string }

/** Run a token command over a store. The command is one already checked (`checkTokenCommand`)
 *  where it arrived. Nothing is rolled back here: whoever runs it runs it in a transaction. */
export function runTokenCommand(store: TokenStore, command: TokenCommand): TokenCommandOutcome {
  const { type, by } = command
  const now = Date.now()
  if (type === 'create-tokens') return { ok: true, type, ...createTokensIn(store, command.tokens, by, now) }
  if (type === 'set-tokens') return { ok: true, type, ...setTokensIn(store, command.edits, by, now) }
  try {
    return { ok: true, type, ...setTokenThemesIn(store, command.themes, command.renames ?? [], by, now) }
  } catch (error) {
    if (error instanceof TokenThemesError) return { ok: false, themes: error.message }
    throw error
  }
}

/** A token command as it arrives (over the network, as JSON): one of these, of its shape, or
 *  an `InvalidCommandError` saying what is wrong. Its entries and its theme list are checked
 *  by the command itself, as the server checks them, and answered in-band or refused. */
export function checkTokenCommand(command: unknown): asserts command is TokenCommand {
  checkCommandObject(command)
  if (typeof command.by !== 'string') throw new InvalidCommandError('no writer')
  if (command.type === 'create-tokens') {
    if (!Array.isArray(command.tokens)) throw new InvalidCommandError('create-tokens has no list of tokens')
    return
  }
  if (command.type === 'set-tokens') {
    if (!Array.isArray(command.edits) || !command.edits.every(isRecord))
      throw new InvalidCommandError('set-tokens has no list of edits')
    return
  }
  if (command.type === 'set-token-themes') return
  throw new InvalidCommandError(`unknown type ${command.type}`)
}

/** The types of the token commands: a command of one of these is checked by `checkTokenCommand`. */
export const TOKEN_COMMAND_TYPES: readonly string[] = ['create-tokens', 'set-tokens', 'set-token-themes']
