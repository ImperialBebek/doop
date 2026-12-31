import { setImmediate as nextTurn } from 'node:timers/promises'
import { Piscina } from 'piscina'
import { afterEach, expect, it, vi } from 'vitest'
import { FrameHtmlNotLoadedError, setHtml, setResidentSource, unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import { indexedPrototype, PrototypeScanError } from '../server/canvas/prototypeIndex.ts'
import { prototypeReport } from '../server/agents/prototypeTools.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { prototypeLinks } from '../shared/prototype.ts'
import type { Canvas, Frame } from '../shared/types.ts'

const button = (target: string) => '<button data-doop-on="click" data-doop-action="navigate:' + target + '">Go</button>'

function frame(id: string, html: string): Frame {
  return {
    id,
    canvasId: 'c',
    name: id,
    html,
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    createdAt: 0,
    updatedAt: 0,
    updatedBy: 'test',
  }
}

function canvas(...frames: Frame[]): Canvas {
  return { id: 'c', name: 'C', frames, createdAt: 0, updatedAt: 0 }
}

async function indexedPrototypeLinks(c: Canvas) {
  return prototypeLinks(await indexedPrototype(c))
}

afterEach(() => vi.restoreAllMocks())

it('expires a queued report without waiting for the active scan or cancelling it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const active = indexedPrototypeLinks(canvas(frame('A', button('A'))))
  const deadline = new AbortController()
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  const next = canvas(frame('B', button('B')))
  const queued = indexedPrototypeLinks(next)
  deadline.abort()
  await expect(Promise.race([active, queued])).rejects.toBeInstanceOf(PrototypeScanError)
  await expect(active).resolves.toHaveLength(1)
  await expect(indexedPrototypeLinks(next)).resolves.toEqual(prototypeLinks(next))
})

it('shares one worker scan across simultaneous reads and updates only changed documents', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const a = frame('A', button('B'))
  const b = frame('B', '<p>plain</p>')
  const c = canvas(a, b)
  const reads = await Promise.all([prototypeReport(c), prototypeReport(c), prototypeReport(c)])
  expect(run).toHaveBeenCalledTimes(1)
  expect(reads[0]).toEqual(reads[1])
  expect(reads[0].interactions[0]).toMatchObject({ targetName: 'B' })

  b.name = 'Renamed'
  c.frames.reverse()
  expect((await prototypeReport(c)).interactions[0]).toMatchObject({ targetName: 'Renamed' })
  c.frames.shift()
  expect((await prototypeReport(c)).interactions[0]!.problem).toContain('B')
  c.frames.push(b)
  expect((await prototypeReport(c)).interactions[0]!.problem).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(1)

  b.html = button('A')
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1]![0]).toMatchObject({ frames: [{ html: button('A') }] })
  unloadHtml(b)
  await expect(indexedPrototypeLinks(c)).rejects.toBeInstanceOf(FrameHtmlNotLoadedError)
  setHtml(b, '<p>opened again</p>')
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
})

it('batches large canvases, yields to the event loop and keeps metadata and documents from the same turn', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const c = canvas(...Array.from({ length: 8 }, (_, i) => frame(String(i), '<div></div>'.repeat(16_000) + button('7'))))
  const last = c.frames.at(-1)!
  const first = prototypeReport(c)
  last.name = 'changed'
  last.html = button('missing')
  c.frames[0]!.hidden = true
  const next = prototypeReport(c)
  await nextTurn()
  expect(run.mock.calls[0]![0].frames.length).toBeLessThan(c.frames.length)
  const original = await first
  expect(original.pages[0]!.startFrameId).toBe('0')
  expect(original.interactions.at(-1)).toMatchObject({ targetName: '7', frameName: '7' })
  const result = await next
  expect(result.pages[0]!.startFrameId).toBe('1')
  expect(result.interactions.at(-1)).toMatchObject({ targetName: null, frameName: 'changed' })
  expect(await prototypeReport(c)).toEqual(result)
})

it('expands compact instances on the worker and retires results when only the component changes', async () => {
  const doc = frame('A', '')
  const c = canvas(doc)
  const source = '<doop-use component="cbutton001" id="abc123"></doop-use>' as SourceHtml
  const render = vi.fn(() => {
    throw new Error('expanded on main thread')
  })
  for (const target of ['B', 'C']) {
    const def = {
      ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
      rev: 1,
      template: button(target).replace('<button ', '<button data-doop-part="root" '),
    }
    setResidentSource(doc, source, render, 128, undefined, [def])
    expect((await prototypeReport(c)).interactions[0]!.action).toBe('navigate:' + target)
    expect(render).not.toHaveBeenCalled()
  }
})

it('bounds outstanding revisions and recovers from a failed worker without a main-thread retry', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const doc = frame('A', button('A'))
  const c = canvas(doc)
  run.mockRejectedValueOnce(new Error('worker stopped'))
  const failed = Promise.allSettled([indexedPrototypeLinks(c), indexedPrototypeLinks(c)])
  doc.html = button('B')
  const second = indexedPrototypeLinks(c)
  doc.html = button('C')
  await expect(indexedPrototypeLinks(c)).rejects.toThrow(/busy/)
  for (const outcome of await failed) {
    expect(outcome.status).toBe('rejected')
    if (outcome.status === 'rejected') expect(outcome.reason).toBeInstanceOf(PrototypeScanError)
  }
  expect((await second)[0]!.interaction.target).toBe('B')
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
})

it('refuses an oversized scan as a whole and leaves the document eligible for a later read', async () => {
  vi.spyOn(Piscina.prototype, 'run').mockResolvedValueOnce(null)
  const c = canvas(frame('A', button('A')))
  await expect(prototypeReport(c)).rejects.toThrow(/Too many interactions/)
  expect(await indexedPrototypeLinks(c)).toEqual(prototypeLinks(c))
})

it('rechecks section targets against each caller’s geometry while sharing one document scan', async () => {
  const run = vi.spyOn(Piscina.prototype, 'run')
  const origin = frame(
    'origin',
    '<button data-doop-on="click" data-doop-action="section:flow%20%2F%201/inner">Go</button>',
  )
  origin.x = -200
  const screen = frame('screen', '<p>Ready</p>')
  const c = canvas(
    origin,
    frame('shape', '<body data-doop-canvas-element="rect"></body>'),
    { ...frame('hidden', ''), hidden: true },
    screen,
  )
  const inner = { id: 'inner', name: 'Review', x: 0, y: 0, width: 150, height: 150 }
  c.pages = [{ id: 'flow / 1', name: 'Launch', sections: [inner] }]
  const valid = prototypeReport(c)
  screen.x = 600
  const empty = prototypeReport(c)
  c.pages[0]!.sections = []
  const missing = prototypeReport(c)
  const first = await valid
  expect(first.pages[0]!.sections[0]).toMatchObject({ startFrameId: screen.id, screenCount: 1 })
  expect(first.interactions[0]).toMatchObject({ targetName: 'Review' })
  expect(first.interactions[0]).not.toHaveProperty('problem')
  expect((await empty).interactions[0]!.problem).toContain('no visible screens')
  expect((await missing).interactions[0]!.problem).toContain('does not exist')
  expect(run).toHaveBeenCalledTimes(1)
})
