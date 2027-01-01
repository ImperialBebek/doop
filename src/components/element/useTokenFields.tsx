import { useState } from 'react'
import {
  aliasOf,
  frameTheme,
  resolveToken,
  tokenLabel,
  type DesignToken,
  type TokenType,
} from '../../../shared/designTokens'
import type { Frame } from '../../../shared/types'
import { commonValue } from '../../lib/cssValues'
import type { ElementInfo, StylePatch } from '../../lib/frameBridge'
import { useStore } from '../../lib/store'
import type { FieldToken } from '../ui/property-field'
import type { PaintInfo } from './paint'
import type { ColorLibrary } from '../ui/picker-tools'
import { createFieldToken, TokenMenu } from './TokenMenu'

/** The token a property is bound to inline, if any. */
function boundToken(
  info: Pick<ElementInfo, 'inline'>,
  property: string,
  tokens: readonly DesignToken[],
): DesignToken | undefined {
  const name = aliasOf(info.inline[property] ?? '')
  return name ? tokens.find((token) => token.name === name) : undefined
}

/** The bound token's name and value in the frame's theme. */
function fieldToken(
  token: DesignToken | undefined,
  tokens: readonly DesignToken[],
  theme: string | undefined,
  actions: Pick<FieldToken, 'onDetach' | 'onPick' | 'picking'>,
): FieldToken | undefined {
  if (!token) return undefined
  const value = resolveToken(tokens, token.name, theme)
  return {
    name: tokenLabel(token.name),
    value,
    ...actions,
  }
}

/* a stable empty list, so a canvas without tokens does not re-render the panel on every store update */
export const NO_TOKENS: readonly DesignToken[] = []

export function colorLibrary(
  { canvasId, html }: { canvasId: string; html?: string },
  tokens: readonly DesignToken[],
  bound: string | undefined,
  literal: string | null,
  onPick: (name: string) => void,
  onDetach: () => void,
): ColorLibrary {
  return {
    tokens,
    theme: html ? (frameTheme(html) ?? undefined) : undefined,
    bound,
    literal,
    onPick,
    onDetach,
    onCreate: (name, value) => createFieldToken(canvasId, name, 'color', value),
  }
}

/** The token a field shows in place of its value (`chip`), and the menu that picks one (`menu`). */
export function useTokenFields<T extends PaintInfo>(
  frame: Frame,
  selection: T[],
  apply: (patch: (info: T) => StylePatch) => void,
) {
  const tokens = useStore((state) => state.canvas?.tokens ?? NO_TOKENS)
  const bound = (property: string) =>
    commonValue(selection, (info) =>
      boundToken(info.vector ? { inline: { ...info.inline, ...info.vector.inline } } : info, property, tokens),
    ) ?? undefined
  const theme = frameTheme(frame.html) ?? undefined
  /* the property whose token menu is open: its button or the bound token's name opens it */
  const [picking, setPicking] = useState<string | null>(null)
  const detach = (property: string, literal: (info: T) => string | null) => () =>
    apply((el) => ({ [property]: property === 'fill' && el.vector ? el.vector.fill : literal(el) }))
  const chip = (property: string, literal: (info: T) => string | null) =>
    fieldToken(bound(property), tokens, theme, {
      onDetach: detach(property, literal),
      onPick: () => setPicking(property),
      picking: picking === property,
    })
  const menu = (
    property: string,
    types: readonly TokenType[],
    literal: (info: T) => string | null,
    /** written with the binding: the side effects the literal control has */
    extra: StylePatch = {},
  ) => (
    <TokenMenu
      canvasId={frame.canvasId}
      types={types}
      tokens={tokens}
      theme={theme}
      literal={commonValue(selection, literal)}
      bound={bound(property)}
      open={picking === property}
      onOpenChange={(open) => setPicking(open ? property : null)}
      onPick={(name) => apply(() => ({ [property]: `var(${name})`, ...extra }))}
      onDetach={detach(property, literal)}
    />
  )
  const colors = (
    property: string,
    literal: (info: T) => string | null,
    extra: StylePatch = {},
    createLiteral = literal,
  ) =>
    colorLibrary(
      frame,
      tokens,
      bound(property)?.name,
      commonValue(selection, createLiteral),
      (name) => apply(() => ({ [property]: `var(${name})`, ...extra })),
      detach(property, literal),
    )
  return { chip, menu, colors, tokens }
}

export type TokenFields = ReturnType<typeof useTokenFields<ElementInfo>>
