import { describe, expect, it } from 'vitest'
import { IMAGE_MODELS } from '../shared/modelMenu.ts'

describe('Nano Banana image model family', () => {
  it('exposes Nano Banana 3, 2.1, and 2 under the Nano Banana family on Gemini', () => {
    const family = IMAGE_MODELS.filter((m) => m.family === 'Nano Banana')
    expect(family.map((m) => ({ id: m.id, name: m.name, provider: m.provider }))).toEqual([
      { id: 'gemini-nano-banana-3', name: 'Nano Banana 3', provider: 'gemini' },
      { id: 'gemini-nano-banana-2.1', name: 'Nano Banana 2.1', provider: 'gemini' },
      { id: 'gemini-3.1-flash-image', name: 'Nano Banana 2', provider: 'gemini' },
    ])
  })
})
