import { describe, expect, it, vi } from 'vitest'
import type { Actor } from '../shared/types'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { existingStyle, existingStyleBrief } = await import('../server/agents/existingStyle.ts')
const { COMPONENTS, DESIGN_BRIEF } = await import('../server/agents/guide.ts')

/**
 * An agent asked for one more page on a canvas that already has a look should reuse that look:
 * the colors and fonts the pages share as tokens, the nav they all repeat as a component,
 * and the existing pages left alone until the human asks for the clean-up.
 */

const human: Actor = { name: 'Kevin', kind: 'user', color: '#2743ee' }

const nav = `<nav class="site-nav"><a class="brand" href="/">Acme</a><a class="link" href="/a">Pricing</a><a class="link" href="/b">Docs</a></nav>`
const screen = (title: string) =>
  `<!doctype html><html><head><style>body { font-family: 'Inter', sans-serif; color: #1A1A1A; background: #fafafa }
  .site-nav { display: flex; gap: 12px } h1 { color: #e5533c }</style></head>
  <body>${nav}<h1>${title}</h1><p style="color:#666">Copy</p></body></html>`

function canvasWithPages(count: number) {
  const canvasId = store.createCanvas('established', 'kevin').id
  for (let index = 0; index < count; index++)
    actions.createFrame(canvasId, { name: `Page ${index + 1}`, html: screen(`Page ${index + 1}`) }, human)
  return canvasId
}

describe('the existing style of a canvas', () => {
  it('says nothing about a canvas with one frame: that is a first frame, not a style', () => {
    expect(existingStyle(store.getCanvas(canvasWithPages(1))!)).toBeNull()
  })

  it('lists the colors and fonts the pages share and the blocks they repeat', () => {
    const style = existingStyle(store.getCanvas(canvasWithPages(3))!)!
    expect(style.frames).toBe(3)
    expect(style.colors).toEqual(
      expect.arrayContaining([
        { value: '#1a1a1a', frames: 3 },
        { value: '#e5533c', frames: 3 },
        { value: '#666666', frames: 3 },
      ]),
    )
    expect(style.fonts).toEqual([{ family: 'Inter', frames: 3 }])
  })

  it('reads no palette once the canvas has tokens', () => {
    const canvasId = canvasWithPages(2)
    actions.createTokens(canvasId, [{ name: '--color-ink', type: 'color', value: '#1a1a1a' }], human)
    const style = existingStyle(store.getCanvas(canvasId)!)!
    expect(style.colors).toEqual([])
    expect(style.fonts).toEqual([])
  })

  it('leaves out demo frames', () => {
    const canvasId = canvasWithPages(2)
    const canvas = store.getCanvas(canvasId)!
    canvas.frames[0]!.demo = true
    expect(existingStyle(canvas)).toBeNull()
  })

  it('briefs the agent to make tokens and components from the pages and to leave the pages alone', () => {
    const style = existingStyle(store.getCanvas(canvasWithPages(3))!)!
    const brief = existingStyleBrief(style, { tokens: false })
    expect(brief).toContain('#e5533c (3 frames)')
    expect(brief).toContain('Inter (3 frames)')
    expect(brief).toContain('create_tokens')
    expect(brief).toContain('Do not rewrite the existing frames')
    expect(brief).not.toContain('replace_matching')
    expect(existingStyleBrief(style, { tokens: true })).not.toContain('create_tokens')
  })
})

describe('the guide on adding to an established canvas', () => {
  it('turns established frames into tokens and keeps replacing the copies for an asked-for clean-up', () => {
    expect(DESIGN_BRIEF).toContain("get_canvas's existingStyle lists the colors")
    expect(DESIGN_BRIEF).toContain('Leave the existing frames as they are unless asked')
    expect(COMPONENTS).toContain('make the block a component from one existing copy')
    expect(COMPONENTS).toContain('do it when the human\n  asked for that clean-up')
    expect(COMPONENTS).not.toContain('replace_matching')
  })
})
