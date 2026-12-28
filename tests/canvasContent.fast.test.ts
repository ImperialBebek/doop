import { expect, it, vi } from 'vitest'
import {
  CanvasContentNotLoadedError,
  contentLoaded,
  setContent,
  setContentMissHandler,
  unloadContent,
} from '../server/canvas/canvasContent.ts'
import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { Canvas } from '../shared/types.ts'

/* A canvas whose components and tokens live in its actor alone has none in memory until they
   are read from it: reading them before that fails loudly, and a copy of the canvas's other
   fields never reads them. */

const canvas = (): Canvas => ({
  id: 'c1',
  name: 'Canvas',
  createdAt: 1,
  updatedAt: 1,
  frames: [],
  tokenThemes: ['old'],
})

const button = { id: 'k1', name: 'Button', rev: 1, history: [] } as unknown as ComponentDef
const ink = { name: '--ink', type: 'color', value: '#111', order: 0, updatedAt: 1, updatedBy: 'Ada' } as DesignToken

it('throws on a read of unloaded components or tokens, and asks for them to be loaded', () => {
  const missed = vi.fn()
  setContentMissHandler(missed)
  const c = canvas()
  expect(contentLoaded(c)).toBe(true)
  unloadContent(c)
  expect(contentLoaded(c)).toBe(false)
  expect(() => c.components).toThrow(CanvasContentNotLoadedError)
  expect(() => c.tokens ?? []).toThrow(CanvasContentNotLoadedError)
  expect(missed).toHaveBeenCalledWith('c1')
  /* nothing is written through them either: a write would stand in for what the actor keeps */
  expect(() => (c.components = [button])).toThrow(CanvasContentNotLoadedError)
  setContentMissHandler(() => {})
})

it('leaves unloaded content out of a copy of the canvas rather than failing it', () => {
  const c = canvas()
  unloadContent(c)
  const copy = { ...c }
  expect('components' in copy).toBe(false)
  expect(JSON.parse(JSON.stringify(c))).toEqual({
    id: 'c1',
    name: 'Canvas',
    createdAt: 1,
    updatedAt: 1,
    frames: [],
    tokenThemes: ['old'],
  })
})

it('reads like any canvas once its content is set, with the actor’s themes', () => {
  const c = canvas()
  unloadContent(c)
  setContent(c, { components: [button], tokens: [ink], themes: ['dark'] })
  expect(contentLoaded(c)).toBe(true)
  expect(c.components).toEqual([button])
  expect(c.tokens).toEqual([ink])
  expect(c.tokenThemes).toEqual(['dark'])
  expect({ ...c }.components).toEqual([button])
  c.components = []
  expect(c.components).toEqual([])
})

it('leaves the fields out for a canvas whose actor keeps none', () => {
  const c = canvas()
  unloadContent(c)
  setContent(c, { components: [], tokens: [], themes: undefined })
  expect(contentLoaded(c)).toBe(true)
  expect(c.components).toBeUndefined()
  expect(c.tokens).toBeUndefined()
  expect(c.tokenThemes).toBeUndefined()
  expect(Object.keys(c)).not.toContain('components')
})
