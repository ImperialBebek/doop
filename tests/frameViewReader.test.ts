import { Piscina } from 'piscina'
import { beforeEach, expect, it, vi } from 'vitest'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Canvas, Frame } from '../shared/types.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
let rows: Frame[] = []
vi.mock('../server/canvas/actor/actorFrames.ts', async (original) => ({
  ...(await original<typeof import('../server/canvas/actor/actorFrames.ts')>()),
  readActorViews: async (_canvasId: string, ids: string[]) => ({
    rows: rows.filter((row) => ids.includes(row.id)),
    revision: 1,
  }),
}))

const { store } = await import('../server/canvas/store.ts')
const { frameViewReader } = await import('../server/canvas/frames/unloadedFrames.ts')
const { firstPage, sentWhole } = await import('../server/canvas/frames/frameViews.ts')

/* The frames of a canvas its actor writes, read for a page of views without opening the canvas. */

let canvas: Canvas
const ids = ['first', 'second', 'third', 'fourth', 'fifth']

beforeEach(() => {
  canvas = store.createCanvas('cold', 'ada')
  const def = blankComponent(() => 'ctext00001', { name: 'Text', by: 'ada', now: 1 })
  canvas.components = [{ ...def, rev: 1, template: `<p>${'.'.repeat(100_000)}</p>` }]
  canvas.frameStore = 'actor'
  rows = ids.map((id) => ({
    id,
    canvasId: canvas.id,
    name: id,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    html: Array.from({ length: 8 }, (_, n) => `<doop-use component="ctext00001" id="${id}${n}"></doop-use>`).join(''),
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'ada',
  }))
})

async function read(mode: 'source' | 'composed') {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const resources = { tokens: [], themes: [], components: canvas.components! }
  const whole = (frame: Frame) => sentWhole(frame, resources, mode, false, 'worker')
  const reader = await frameViewReader(canvas, ids, (frames) => firstPage(frames.filter(whole)).full)
  const woken = run.mock.calls.length
  run.mockRestore()
  return { reader, woken }
}

it('writes out as many as one page holds, and says where it stopped', async () => {
  const { reader, woken } = await read('composed')
  expect(woken).toBe(3)
  expect(ids.map(reader.reached)).toEqual([true, true, true, false, false])
  expect(reader.read('third')!.html).toHaveLength(reader.read('first')!.html.length)
  expect(reader.reached('never made')).toBe(true)
  expect(reader.read('never made')).toBeUndefined()
})

it('reads all of them where their source is what is sent', async () => {
  const { reader, woken } = await read('source')
  expect(woken).toBe(5)
  expect(ids.every(reader.reached)).toBe(true)
})
