import { describe, expect, it } from 'vitest'
import type { DesignToken } from '../shared/designTokens.ts'
import type { CustomFont } from '../shared/fonts.ts'
import { restylesNoFrame, type RestyleCause } from '../shared/tokenCommands.ts'

/* A token write that renames nothing changes a lean frame only through a font it names: the
   restyle then reads no frame at all (server/canvas/actions.ts `restyleTokenFrames`). */

const token = (name: string, value: string, themes?: Record<string, string>): DesignToken =>
  ({ name, type: 'fontFamily', value, themes, order: 0, updatedAt: 0, updatedBy: 'test' }) as DesignToken

const supplies = {
  themes: [],
  tokens: [token('--font-brand', '"Brand Sans", sans-serif'), token('--font-ui', 'system-ui', { dark: 'Inter' })],
  fonts: [{ family: 'Brand Sans' } as CustomFont],
}

const skips = (cause: RestyleCause, lean = true) => restylesNoFrame(cause, supplies, lean)

describe('a restyle that reads no frame', () => {
  it('is one for values that name no family the canvas can load', () => {
    expect(skips({ values: ['#0055ff', 'color-mix(in srgb, var(--brand) 40%, white)', '12px'] })).toBe(true)
    expect(skips({ values: [] })).toBe(true)
  })

  it('is not one for a library family or a hosted one, quoted or bare', () => {
    expect(skips({ values: ['"Brand Sans", sans-serif'] })).toBe(false)
    expect(skips({ values: ['Inter, sans-serif'] })).toBe(false)
  })

  it('follows an alias to the family it names, in a theme too', () => {
    expect(skips({ values: ['var(--font-brand)'] })).toBe(false)
    expect(skips({ values: ['var(--font-ui)'] })).toBe(false)
    expect(skips({ values: ['var(--font-missing)'] })).toBe(true)
  })

  it('is never one for a rename, or where frames are stored composed', () => {
    expect(skips({ renames: [{ rename: { kind: 'token', from: '--brand', to: '--primary' }, marks: [] }] })).toBe(false)
    expect(skips({ values: ['#0055ff'] }, false)).toBe(false)
  })
})
