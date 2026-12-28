import type { DesignToken } from '../../../shared/designTokens.ts'
import type { TokenWrite } from '../../../shared/tokenCommands.ts'

/** Mutations shared by the live store and the private copy used to prepare a restyle. */
export function upsertTokens(tokens: DesignToken[], inputs: TokenWrite[], by: string, now: number) {
  const written: DesignToken[] = []
  for (const input of inputs) {
    let token = tokens.find((t) => t.name === input.name)
    if (token) {
      token.type = input.type
      token.value = input.value
      token.themes = input.themes && Object.keys(input.themes).length ? input.themes : undefined
      token.description = input.description || undefined
      if (input.order !== undefined) token.order = input.order
      token.updatedAt = now
      token.updatedBy = by
    } else {
      const last = tokens.reduce((max, t) => Math.max(max, t.order), 0)
      token = {
        name: input.name,
        type: input.type,
        value: input.value,
        ...(input.themes && Object.keys(input.themes).length ? { themes: input.themes } : {}),
        ...(input.description ? { description: input.description } : {}),
        order: input.order ?? last + 1,
        updatedAt: now,
        updatedBy: by,
      }
      tokens.push(token)
    }
    written.push(token)
  }
  tokens.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
  return written
}

export function keepThemes(tokens: DesignToken[], themes: string[], by: string, now: number) {
  const written: DesignToken[] = []
  for (const token of tokens) {
    if (!token.themes) continue
    const kept = Object.fromEntries(Object.entries(token.themes).filter(([theme]) => themes.includes(theme)))
    if (Object.keys(kept).length === Object.keys(token.themes).length) continue
    token.themes = Object.keys(kept).length ? kept : undefined
    token.updatedAt = now
    token.updatedBy = by
    written.push(token)
  }
  return written
}

export function moveTheme(tokens: DesignToken[], from: string, to: string, by: string, now: number) {
  const written: DesignToken[] = []
  for (const token of tokens) {
    if (!token.themes || !(from in token.themes)) continue
    const { [from]: moved, ...rest } = token.themes
    token.themes = { ...rest, ...(moved === undefined ? {} : { [to]: moved }) }
    token.updatedAt = now
    token.updatedBy = by
    written.push(token)
  }
  return written
}
