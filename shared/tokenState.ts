import type { DesignToken } from './designTokens.ts'

/** A canvas's design tokens, in its order, and its token themes, in theirs. */
export interface TokenState {
  readonly tokens: readonly DesignToken[]
  readonly themes: readonly string[]
}

/** One token as a command writes it: a new one lands at the end of the canvas's order, an
 *  existing one keeps its place unless `order` moves it. */
export type TokenWrite = Pick<DesignToken, 'name' | 'type' | 'value'> & {
  themes?: Record<string, string>
  description?: string
  order?: number
}

/**
 * A canvas's tokens and themes as a token command changes them (shared/tokenCommands.ts), before
 * the host that keeps the canvas stores them. A token is never changed in place, so what the host
 * holds, and what a worker was sent, stay as they were, and `tokenChanges` says what moved.
 */
export class TokenDraft implements TokenState {
  tokens: readonly DesignToken[]
  themes: readonly string[]
  /** who changes the tokens, and when: on every token the draft writes */
  private readonly stamp: Pick<DesignToken, 'updatedAt' | 'updatedBy'>

  constructor({ tokens, themes }: TokenState, by: string, now: number) {
    this.tokens = tokens
    this.themes = themes
    this.stamp = { updatedAt: now, updatedBy: by }
  }

  set(writes: readonly TokenWrite[]) {
    const tokens = [...this.tokens]
    for (const { order, ...write } of writes) {
      const at = tokens.findIndex((token) => token.name === write.name)
      const last = tokens.reduce((max, token) => Math.max(max, token.order), 0)
      const token = tidied({ ...write, order: order ?? tokens[at]?.order ?? last + 1, ...this.stamp })
      if (at === -1) tokens.push(token)
      else tokens[at] = token
    }
    this.tokens = tokens.sort(byTokenOrder)
  }

  /** Renamed in place: its order and description ride along. */
  rename(from: string, to: string) {
    this.tokens = this.tokens.map((token) => (token.name === from ? { ...token, name: to, ...this.stamp } : token))
  }

  delete(name: string) {
    this.tokens = this.tokens.filter((token) => token.name !== name)
  }

  /** The theme list replaced: tokens drop their values under a theme that left. */
  setThemes(themes: readonly string[]) {
    this.themes = themes
    this.tokens = this.tokens.map((token) => {
      const values = Object.entries(token.themes ?? {})
      const kept = values.filter(([theme]) => themes.includes(theme))
      return kept.length === values.length
        ? token
        : tidied({ ...token, themes: Object.fromEntries(kept), ...this.stamp })
    })
  }

  /** A theme renamed: the list entry, and every token's value under it. */
  renameTheme(from: string, to: string) {
    this.themes = this.themes.map((theme) => (theme === from ? to : theme))
    this.tokens = this.tokens.map((token) => {
      const { [from]: moved, ...rest } = token.themes ?? {}
      return moved === undefined ? token : { ...token, themes: { ...rest, [to]: moved }, ...this.stamp }
    })
  }
}

/** The canvas's order: by `order`, then by name. */
export function byTokenOrder(a: DesignToken, b: DesignToken): number {
  return a.order - b.order || a.name.localeCompare(b.name)
}

/** A token without the fields that say nothing: no theme values, no description. */
function tidied({ themes, description, ...token }: DesignToken): DesignToken {
  return {
    ...token,
    ...(themes && Object.keys(themes).length ? { themes } : {}),
    ...(description ? { description } : {}),
  }
}

/** What a host writes to go from one state of a canvas's tokens to the next: the tokens that are
 *  new or not as they were, the names that went, and whether the theme list is another. */
export function tokenChanges(
  before: TokenState,
  after: TokenState,
): { written: DesignToken[]; removed: string[]; themes: boolean } {
  const held = new Map(before.tokens.map((token) => [token.name, token]))
  const names = new Set(after.tokens.map((token) => token.name))
  return {
    written: after.tokens.filter((token) => !same(held.get(token.name), token)),
    removed: [...held.keys()].filter((name) => !names.has(name)),
    themes: !same(before.themes, after.themes),
  }
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
