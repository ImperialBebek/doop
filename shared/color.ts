export function parseHex(input: string) {
  const hex = input.trim().replace(/^#/, '').toLowerCase()
  if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(hex)) return null
  const full = hex.length <= 4 ? [...hex].map((c) => c + c).join('') : hex
  const at = (i: number) => parseInt(full.slice(i, i + 2), 16)
  return { r: at(0), g: at(2), b: at(4), a: full.length === 8 ? Number((at(6) / 255).toFixed(3)) : 1 }
}

export function parseColorAlpha(color: string | null): number | null {
  if (!color) return null
  const text = color.trim().toLowerCase()
  if (text === 'transparent') return 0
  if (text.startsWith('#')) return parseHex(text)?.a ?? null
  const alpha =
    /^(?:rgba?|hsla?)\([^,]+,[^,]+,[^,]+,\s*([^,\s]+)\s*\)$/.exec(text)?.[1] ?? /\/\s*([^\s)]+)\s*\)$/.exec(text)?.[1]
  if (alpha === undefined) {
    if (/^[a-z]+$/.test(text)) return 1
    return /^(?:rgba?|hsla?|hwb|oklch|oklab|lch|lab|color)\((?!\s*from\b)[^()/]+\)$/.test(text) ? 1 : null
  }
  const value = alpha.endsWith('%') ? Number(alpha.slice(0, -1)) / 100 : Number(alpha)
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null
}
