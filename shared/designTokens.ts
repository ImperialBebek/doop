import { firstBlock, withoutBlock } from './htmlBlocks.ts'
import { placeInHead } from './htmlSlots.ts'

import { DependencyIndex } from './dependencyIndex.ts'
import { DOOP_ATTR } from './doopAttrs.ts'

export const TOKEN_TYPES = [
  'color',
  'opacity',
  'radius',
  'spacing',
  'container',
  'breakpoint',
  'fontFamily',
  'fontWeight',
  'fontSize',
  'lineHeight',
  'letterSpacing',
] as const
export type TokenType = (typeof TOKEN_TYPES)[number]

export function isTokenType(value: unknown): value is TokenType {
  return typeof value === 'string' && (TOKEN_TYPES as readonly string[]).includes(value)
}

/** The add menu's three groups, in its order: surface, layout, type. */
export const TOKEN_GROUPS: readonly (readonly TokenType[])[] = [
  ['color', 'opacity', 'radius'],
  ['spacing', 'container', 'breakpoint'],
  ['fontFamily', 'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing'],
]

/** The Tailwind v4 `@theme` namespace each type lives under. */
const TOKEN_NAMESPACE: Record<TokenType, string> = {
  color: '--color-',
  opacity: '--opacity-',
  radius: '--radius-',
  spacing: '--spacing-',
  container: '--container-',
  breakpoint: '--breakpoint-',
  fontFamily: '--font-',
  fontWeight: '--font-weight-',
  fontSize: '--text-',
  lineHeight: '--leading-',
  letterSpacing: '--tracking-',
}

export interface DesignToken {
  /** the CSS custom property name, `--color-primary`; unique per canvas */
  name: string
  type: TokenType
  /** a CSS value, or `var(--other)` to alias another token */
  value: string
  /** the value under a canvas theme (light, dark, …) where it differs from `value` */
  themes?: Record<string, string>
  description?: string
  /** display order within the canvas, lowest first */
  order: number
  updatedAt: number
  updatedBy: string
}

export type DesignTokenInput = Pick<DesignToken, 'name' | 'type' | 'value'> & {
  description?: string
  themes?: Record<string, string>
}
export const MAX_TOKEN_THEMES = 8
/** The theme a token's `value` belongs to: always there, never renamed or removed. */
export const DEFAULT_THEME = 'default'
const THEME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

export function isThemeName(value: unknown): value is string {
  return typeof value === 'string' && value !== DEFAULT_THEME && THEME_RE.test(value)
}

/** One rename of a theme: every token's value under `from` moves to `to`. */
export interface ThemeRename {
  from: string
  to: string
}

/** The themes a token list defines values for, in the canvas's order first. */
function themesOf(tokens: readonly DesignToken[], order: readonly string[] = []): string[] {
  const seen = new Set<string>()
  for (const token of tokens) for (const theme of Object.keys(token.themes ?? {})) seen.add(theme)
  return [...order.filter((theme) => seen.has(theme)), ...[...seen].filter((theme) => !order.includes(theme)).sort()]
}

/** One entry of a set_tokens batch: change, rename or delete a token by name. */
export interface TokenEdit {
  name: string
  newName?: string
  type?: TokenType
  value?: string | number
  /** merged into the token's theme values; null removes that theme's value */
  themes?: Record<string, string | number | null>
  description?: string
  order?: number
  delete?: boolean
}

/** What one entry of a create or set batch came to; errors ride in-band. */
export type TokenResult =
  | { name: string; result: 'created' | 'updated' | 'deleted' }
  | { name: string; result: 'error'; message: string }

export const MAX_TOKENS = 500
const MAX_TOKEN_VALUE = 512
export const MAX_TOKEN_DESCRIPTION = 1024

const NAME_RE = /^--[a-zA-Z0-9_-]+$/

export function isTokenName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && NAME_RE.test(value)
}

export function normalizeTokenName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text = value.trim().replace(/\s+/g, '-')
  return text && !text.startsWith('--') ? `--${text.replace(/^-+/, '')}` : text
}

/** How a name reads in the UI: without the `--` CSS needs. */
export function tokenLabel(name: string): string {
  return name.replace(/^--/, '')
}

/** The token another's value aliases, or null for a literal. */
export function aliasOf(value: string): string | null {
  const m = /^var\(\s*(--[a-zA-Z0-9_-]+)\s*\)$/.exec(value.trim())
  return m?.[1] ?? null
}

/** Token values must not break out of a CSS declaration or its style block. */
export function normalizeTokenValue(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > MAX_TOKEN_VALUE) return null
  if (/[;{}<>\n\r\\]/.test(trimmed)) return null
  return /\bdevice-cmyk\s*\(/i.test(trimmed) ? null : trimmed
}

/** A token's value under a theme: its override there, else its default. */
export function effectiveValue(token: Pick<DesignToken, 'value' | 'themes'>, theme?: string): string {
  const override = theme ? token.themes?.[theme] : undefined
  return override === undefined ? token.value : override
}

/** Resolve a value through its aliases, under a theme when given; null when
 *  a link is missing or circular. */
export function resolveToken(tokens: readonly DesignToken[], name: string, theme?: string): string | null {
  const seen = new Set<string>()
  let current = name
  for (;;) {
    if (seen.has(current)) return null
    seen.add(current)
    const token = tokens.find((t) => t.name === current)
    if (!token) return null
    const value = effectiveValue(token, theme)
    const next = aliasOf(value)
    if (next === null) return value
    current = next
  }
}

export function resolveColorToken(tokens: readonly DesignToken[] | undefined, name: string | undefined) {
  if (!name || !tokens?.some((token) => token.name === name && token.type === 'color')) return null
  return resolveToken(tokens, name)
}

/** Order for the panel and the exports: by group, then by `order`. */
export function sortTokens(tokens: readonly DesignToken[]): DesignToken[] {
  const rank = new Map<TokenType, number>()
  TOKEN_GROUPS.flat().forEach((type, i) => rank.set(type, i))
  return [...tokens].sort(
    (a, b) => (rank.get(a.type) ?? 0) - (rank.get(b.type) ?? 0) || a.order - b.order || a.name.localeCompare(b.name),
  )
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The tokens whose full name matches `pattern`: a case-insensitive glob where `*` is any run
 *  of characters ("--color-*", "*-500", "*brand*"). The get_tokens filter on both surfaces. */
export function tokensNamed<T extends { name: string }>(tokens: readonly T[], pattern: string): T[] {
  const re = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`, 'i')
  return tokens.filter((token) => re.test(token.name))
}

/** What marks the `<style>` holding token values. */
export const TOKEN_BLOCK = new RegExp(`\\b${DOOP_ATTR.tokens}\\b`, 'i')

/** Whether the design names a token, through `var(--name)` or `var(--name,`. */
export function usesToken(html: string, name: string): boolean {
  return new RegExp(`var\\(\\s*${escapeRegExp(name)}\\s*[,)]`).test(html)
}

// Token arrays belong to one resource set. The editor and the stores can
// mutate them in place. Recheck the actual values, even if an edit, undo
// or rollback reused the timestamp. Never keep the token objects here.
const aliases = new WeakMap<readonly DesignToken[], DependencyIndex>()

function tokenIndex(tokens: readonly DesignToken[]) {
  let index = aliases.get(tokens)
  if (!index) aliases.set(tokens, (index = new DependencyIndex()))
  return index
}

function reads(index: DependencyIndex, token: DesignToken) {
  const values = [token.value, ...Object.values(token.themes ?? {})]
  const stamp = JSON.stringify(values)
  const known = index.dependencies(token.name, stamp)
  if (known) return known
  const counts = new Map<string, number>()
  for (const value of values) {
    for (const ref of referencedTokens(value)) counts.set(ref, (counts.get(ref) ?? 0) + 1)
  }
  index.replace(token.name, stamp, counts)
  return counts
}

/** Only direct readers need rewrites on rename. Refresh the index first because arrays can mutate in place. */
export function tokenReaders(tokens: readonly DesignToken[], name: string): DesignToken[] {
  const index = tokenIndex(tokens)
  const present = new Set<string>()
  for (const token of tokens) {
    present.add(token.name)
    reads(index, token)
  }
  for (const source of index.sources()) if (!present.has(source)) index.delete(source)
  const readers = index.consumers(name)
  // Dependency extraction is conservative. Match only a complete var()
  // name before changing a value, preserving the token command's rules.
  return readers
    ? tokens.filter(
        (token) =>
          readers.has(token.name) &&
          [token.value, ...Object.values(token.themes ?? {})].some((value) => usesToken(value, name)),
      )
    : []
}

/** All names a design reads, including missing targets. A later definition
 * of one of those targets must expire the previous render. */
export function tokenDependencyNames(html: string, tokens: readonly DesignToken[]): Set<string> {
  const names = new Set<string>()
  if (!html.includes('var(')) return names
  const design = withoutBlock(html, firstBlock(html, 'style', TOKEN_BLOCK))
  for (const match of design.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*[,)]/g)) names.add(match[1]!)
  if (!names.size || !tokens.length) return names
  const index = tokenIndex(tokens)
  const byName = new Map(tokens.map((token) => [token.name, token]))
  for (const source of index.sources()) if (!byName.has(source)) index.delete(source)
  // Set iteration visits each newly discovered name once, even in cycles.
  for (const name of names) {
    const token = byName.get(name)
    if (token) for (const ref of reads(index, token).keys()) names.add(ref)
  }
  return names
}

/** Compose only the defined tokens in the closure, in their usual CSS order. */
export function tokensUsedBy(html: string, tokens: readonly DesignToken[]): DesignToken[] {
  if (!tokens.length || !html.includes('var(')) return []
  const names = tokenDependencyNames(html, tokens)
  return sortTokens(tokens.filter((token) => names.has(token.name)))
}

/** The custom properties a value reads through `var()`, anywhere in it. */
export function referencedTokens(value: string): string[] {
  return [...value.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]!)
}

function declarations(pairs: readonly (readonly [string, string])[]): string {
  return pairs.map(([name, value]) => `${name}:${value}`).join(';')
}

export function tokensCss(tokens: readonly DesignToken[], themeOrder: readonly string[] = []): string {
  if (!tokens.length) return ''
  const sorted = sortTokens(tokens)
  const blocks = [`:root{${declarations(sorted.map((t) => [t.name, t.value]))}}`]
  for (const theme of allThemes(sorted, themeOrder)) {
    /*
     * Redeclare every token, even in a theme with no overrides. Nested themes need to reset inherited values and
     * resolve aliases locally.
     */
    const pairs = sorted.map((t) => [t.name, effectiveValue(t, theme)] as const)
    blocks.push(`:root[${DOOP_ATTR.theme}="${theme}"],[${DOOP_ATTR.theme}="${theme}"]{${declarations(pairs)}}`)
  }
  return blocks.join('\n')
}

/** The canvas's themes in order, then any a token names that the list lacks. */
function allThemes(tokens: readonly DesignToken[], order: readonly string[]): string[] {
  return [...order, ...themesOf(tokens).filter((theme) => !order.includes(theme))]
}

export function withTokenBlock(
  html: string,
  tokens: readonly DesignToken[],
  themeOrder: readonly string[] = [],
): string {
  return placeTokenBlock(html, tokensCss(tokensUsedBy(html, tokens), themeOrder))
}

/** The HTML with `css` as its managed token block: replaced where one is, put first in the
 *  head where none is, removed when `css` is empty. The input itself when nothing changes. */
export function placeTokenBlock(html: string, css: string): string {
  const existing = firstBlock(html, 'style', TOKEN_BLOCK)
  if (!css) return withoutBlock(html, existing)
  const tag = `<style ${DOOP_ATTR.tokens}>${css}</style>`
  if (existing) {
    const { start, end } = existing
    return html.slice(start, end) === tag ? html : `${html.slice(0, start)}${tag}${html.slice(end)}`
  }
  return placeInHead(html, tag)
}

/** The stem a new token of each type is named from: `radius-1`, `color-2`. */
const TOKEN_NAME_STEM: Record<TokenType, string> = {
  color: 'color',
  opacity: 'opacity',
  radius: 'radius',
  spacing: 'spacing',
  container: 'container',
  breakpoint: 'breakpoint',
  fontFamily: 'font',
  fontWeight: 'weight',
  fontSize: 'size',
  lineHeight: 'line-height',
  letterSpacing: 'letter-spacing',
}

/** The next free `stem-N` name for a type, counting from 1. */
export function nextTokenName(tokens: readonly Pick<DesignToken, 'name'>[], type: TokenType): string {
  const taken = new Set(tokens.map((t) => t.name))
  for (let i = 1; ; i++) {
    const name = `--${TOKEN_NAME_STEM[type]}-${i}`
    if (!taken.has(name)) return name
  }
}

/** The HTML (or CSS) with every `data-doop-theme="from"` switched to `to`, an unquoted one in
 *  an attribute selector (`[data-doop-theme=from]`) too. */
export function renameThemeAttrs(html: string, from: string, to: string): string {
  const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return html
    .replace(new RegExp(`(${DOOP_ATTR.theme}\\s*=\\s*)(["'])${escaped}\\2`, 'g'), `$1$2${to}$2`)
    .replace(new RegExp(`(${DOOP_ATTR.theme}\\s*=\\s*)${escaped}(?=[\\s/>\\]])`, 'g'), `$1"${to}"`)
}

const ROOT_TAG_RE = /<(html|body)\b([^>]*)>/i
/* a quoted value, or an unquoted one up to the next space or tag end */
const THEME_ATTR_RE = new RegExp(`\\s*${DOOP_ATTR.theme}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>\`]+))`, 'i')

/** The theme a frame's root switches to, or null for the default. */
export function frameTheme(html: string): string | null {
  const root = ROOT_TAG_RE.exec(html)
  const m = root ? THEME_ATTR_RE.exec(root[2]!) : null
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null
}

/** Null restores the default theme. */
export function withFrameTheme(html: string, theme: string | null): string {
  const root = ROOT_TAG_RE.exec(html)
  if (!root) return html
  const attrs = root[2]!.replace(THEME_ATTR_RE, '')
  const tag = `<${root[1]}${attrs}${theme ? ` ${DOOP_ATTR.theme}="${theme}"` : ''}>`
  return `${html.slice(0, root.index)}${tag}${html.slice(root.index + root[0].length)}`
}

/** A name under its type's Tailwind namespace: `--primary` as a color is
 *  `--color-primary`; a name already there is kept. */
export function tailwindName(token: Pick<DesignToken, 'name' | 'type'>): string {
  const prefix = TOKEN_NAMESPACE[token.type]
  return token.name.startsWith(prefix) ? token.name : `${prefix}${token.name.slice(2)}`
}

/** A Tailwind v4 `@theme { }` block, aliases rewritten to their namespaced names. */
/** Namespacing can make distinct token names collide. */
function tailwindNames(tokens: readonly DesignToken[]): Map<string, string> {
  const raw = new Set(tokens.map((t) => t.name))
  const counts = new Map<string, number>()
  for (const t of tokens) counts.set(tailwindName(t), (counts.get(tailwindName(t)) ?? 0) + 1)
  return new Map(
    tokens.map((t) => {
      const name = tailwindName(t)
      const collides = (counts.get(name) ?? 0) > 1 || (name !== t.name && raw.has(name))
      return [t.name, collides ? t.name : name]
    }),
  )
}

export function tokensTailwind(tokens: readonly DesignToken[], themeOrder: readonly string[] = []): string {
  if (!tokens.length) return ''
  const renamed = tailwindNames(tokens)
  /* Rewrite references inside expressions as well as simple aliases. */
  const rewrite = (value: string) =>
    value.replace(/var\(\s*(--[a-zA-Z0-9_-]+)((?:\s|\/\*[\s\S]*?\*\/)*[,)])/g, (whole, name: string, end: string) =>
      renamed.has(name) ? `var(${renamed.get(name)}${end}` : whole,
    )
  const sorted = sortTokens(tokens)
  const lines = sorted.map((t) => `  ${renamed.get(t.name)}: ${rewrite(t.value)};`)
  const blocks = [`@theme {\n${lines.join('\n')}\n}`]
  for (const theme of allThemes(sorted, themeOrder)) {
    const lines = sorted.map((t) => `  ${renamed.get(t.name)}: ${rewrite(effectiveValue(t, theme))};`)
    blocks.push(`[${DOOP_ATTR.theme}="${theme}"] {\n${lines.join('\n')}\n}`)
  }
  return blocks.join('\n\n')
}

const TYPE_LABEL: Record<TokenType, string> = {
  color: 'Color',
  opacity: 'Opacity',
  radius: 'Radius',
  spacing: 'Spacing',
  container: 'Container',
  breakpoint: 'Breakpoint',
  fontFamily: 'Font family',
  fontWeight: 'Font weight',
  fontSize: 'Font size',
  lineHeight: 'Line height',
  letterSpacing: 'Letter spacing',
}

/** A markdown table per type: the styleguide's token section. */
export function tokensMarkdown(tokens: readonly DesignToken[], themeOrder: readonly string[] = []): string {
  if (!tokens.length) return ''
  const sorted = sortTokens(tokens)
  const themes = themesOf(sorted, themeOrder)
  const head = `| Token | Value |${themes.map((m) => ` ${m} |`).join('')} Use |\n| --- | --- |${themes.map(() => ' --- |').join('')} --- |`
  const sections: string[] = []
  for (const group of TOKEN_GROUPS) {
    for (const type of group) {
      const rows = sorted.filter((t) => t.type === type)
      if (!rows.length) continue
      const lines = rows.map((t) => {
        const cells = themes.map((m) => (t.themes?.[m] === undefined ? ' |' : ` \`${t.themes[m]}\` |`)).join('')
        return `| \`${t.name}\` | \`${t.value}\` |${cells} ${t.description ?? ''} |`
      })
      sections.push(`### ${TYPE_LABEL[type]}\n\n${head}\n${lines.join('\n')}`)
    }
  }
  return sections.join('\n\n')
}

/** The tokens as agents see them in get_canvas: compact, one entry each. */
export function describeTokens(tokens: readonly DesignToken[]): {
  name: string
  type: TokenType
  value: string
  themes?: Record<string, string>
  description?: string
}[] {
  return sortTokens(tokens).map((t) => ({
    name: t.name,
    type: t.type,
    value: t.value,
    ...(t.themes && Object.keys(t.themes).length ? { themes: t.themes } : {}),
    ...(t.description ? { description: t.description } : {}),
  }))
}

/** What an agent needs to know about a canvas's tokens — one paragraph. */
export function tokensBrief(tokens: readonly DesignToken[], themeOrder: readonly string[] = []): string {
  const names = sortTokens(tokens)
    .map((t) => `${t.name} (${t.type}: ${t.value})`)
    .join(', ')
  const themes = themesOf(tokens, themeOrder)
  return (
    `Design tokens (${names}): use one by writing var(--name) in CSS — background: var(--color-primary) — ` +
    `never the literal value, so a token change restyles every frame at once. Doop supplies the values to ` +
    `every frame by itself (a <style ${DOOP_ATTR.tokens}> block in what is rendered); do not define them yourself. ` +
    (themes.length
      ? `Themes (${themes.join(', ')}) give some tokens a different value: put ${DOOP_ATTR.theme}="${themes[0]}" on a frame's <html> (or on one subtree) to switch it there. `
      : '') +
    `Breakpoint tokens describe responsive variants, which on a canvas are separate frames. ` +
    `Add a value the design needs and no token holds with create_tokens, rather than writing it into a frame.`
  )
}

/** What an agent hears on a canvas with no tokens: where a brief's values go. */
export const NO_TOKENS_BRIEF =
  'This canvas has no design tokens yet. Before the first frame, create the palette, fonts, type scale, radii and ' +
  'spacing your brief settles on with create_tokens, and write var(--name) in frames, so every frame shares one set ' +
  'of values. save_decision is for why you chose them, not for the values.'
