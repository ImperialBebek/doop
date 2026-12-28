import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { wakingMap } from '../shared/frameLift.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Frame } from '../shared/types.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { setHtml, setResidentSource, unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import { keepFrameMap } from '../server/canvas/frames/frameMaps.ts'
import { onOperation } from '../server/canvas/workBudget.ts'
import { writtenFrames } from '../server/canvas/frames/writeOut.ts'

/* A pass over the frames of a page or a canvas has them written out on a worker first
   (server/canvas/frames/writeOut.ts), however many more there are than the server keeps written out. */

const def: ComponentDef = {
  ...blankComponent(() => 'cpicture01', { name: 'Picture', by: 'Ada', now: 1 }),
  rev: 1,
  template: `<figure data-doop-part="root"><b data-doop-part="name" data-doop-prop="label">Name</b><i data-doop-part="fill">${'x'.repeat(40_000)}</i></figure>`,
  props: [{ name: 'label', type: 'text' }],
}

/** A frame held as its references, and the HTML it stands for. */
function frameOf(id: string, words = id, copies = 90) {
  const uses = Array.from(
    { length: copies },
    (_, at) => `<doop-use component="cpicture01" id="p${String(at).padStart(5, '0')}" label="${at}"></doop-use>`,
  )
  const { view, map } = wakingMap(`<html><body><p>${words}</p>${uses.join('')}</body></html>`, [def], id)
  const frame = { id, canvasId: 'canvas', name: id, x: 0, y: 0, width: 10, height: 10, html: view } as Frame
  keepFrameMap(frame, map)
  return { frame, html: view }
}

/* together more than the server keeps written out, so reading them in turn writes out each one */
const many = () => Array.from({ length: 12 }, (_, at) => frameOf(`frame${at}`))

let writtenHere: string[] = []
let stop = () => {}
beforeEach(() => {
  writtenHere = []
  stop = onOperation({ begin: ({ name }) => writtenHere.push(name), end: () => {} })
})
afterEach(() => {
  stop()
  vi.restoreAllMocks()
})

it('gives every frame whole, with nothing written out on this thread', async () => {
  const all = many()
  writtenHere = []
  const ready = await writtenFrames('canvas', () => all.map(({ frame }) => frame))
  for (const { frame, html } of all) {
    const whole = ready.whole(frame)
    expect(whole.html === html).toBe(true)
    expect(whole).toMatchObject({ id: frame.id, name: frame.name, width: 10 })
  }
  expect(writtenHere).toEqual([])
})

it('gives a frame changed, added or removed meanwhile as it is in the end', async () => {
  const all = many()
  let frames = all.map(({ frame }) => frame)
  const ready = writtenFrames('canvas', () => frames)
  await nextTurn()
  const added = frameOf('added')
  const again = frameOf('frame3', 'written again')
  setHtml(frames[0]!, '<p>edited</p>')
  frames = [...frames.filter(({ id }) => id !== 'frame3' && id !== 'frame5'), again.frame, added.frame]
  crowdOut()
  const { whole } = await ready
  writtenHere = []
  expect(whole(frames[0]!).html).toBe('<p>edited</p>')
  expect(whole(again.frame).html === again.html).toBe(true)
  expect(whole(added.frame).html === added.html).toBe(true)
  expect(writtenHere).toEqual([])
})

it('gives those who read the same canvas at once the same HTML, one of them leaving early', async () => {
  const all = many()
  const frames = all.map(({ frame }) => frame)
  let left = false
  const [first, second] = [writtenFrames('canvas', () => frames), writtenFrames('canvas', () => frames)]
  const leaving = writtenFrames(
    'canvas',
    () => frames,
    () => left,
  )
  await nextTurn()
  left = true
  await leaving
  const [one, other] = await Promise.all([first, second])
  writtenHere = []
  for (const { frame, html } of all) {
    expect(one.whole(frame).html === html).toBe(true)
    expect(other.whole(frame).html === html).toBe(true)
  }
  expect(writtenHere).toEqual([])
})

/** A frame the worker refuses to write out, saying so each time it is asked to. */
function refused(id: string) {
  const { frame } = frameOf(id, id, 1)
  const source = '<doop-use component="cpicture01" id="p1"></doop-use>' as SourceHtml
  /* a checksum no rendering has */
  setResidentSource(frame, source, () => `<p>${id}</p>`, 10, 'none', [def])
  return frame
}

it('reads a frame here when the worker cannot write it out, and lets go of one that left memory', async () => {
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  const [here, gone] = [refused('here'), refused('gone')]
  const ready = writtenFrames('canvas', () => [here, gone])
  unloadHtml(gone)
  const { whole } = await ready
  expect(whole(here).html).toBe('<p>here</p>')
  expect(whole(gone)).toBe(gone)
  expect(said).toHaveBeenCalled()
})

it('goes on from an earlier answer, writing out only what changed since', async () => {
  const said = vi.spyOn(console, 'error').mockImplementation(() => {})
  const asked = () => said.mock.calls.filter(([, canvasId]) => canvasId === 'again').length
  const [same, changing] = [refused('same'), refused('changing')]
  const frames = [same, changing]
  const first = await writtenFrames('again', () => frames)
  expect(asked()).toBe(2)
  const second = await writtenFrames('again', () => frames, undefined, first)
  expect(asked()).toBe(2)
  expect(second.whole(same).html).toBe('<p>same</p>')
  frames[1] = refused('changing')
  const third = await writtenFrames('again', () => frames, undefined, second)
  expect(asked()).toBe(3)
  expect(third.whole(frames[1]).html).toBe('<p>changing</p>')
})

it('says where a pass writes out many frames in one turn, once per place', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  const said = () =>
    error.mock.calls
      .map(([, said]) => String((said as Error)?.stack))
      .filter((stack) => stack.includes('in one turn of the event loop'))
  const frames = many().map(({ frame }) => frame)
  const pass = () => frames.reduce((length, frame) => length + frame.html.length, 0)
  await nextTurn()
  for (let round = 0; round < 2; round++) {
    pass()
    await nextTurn()
  }
  expect(said()).toEqual([expect.stringContaining('writeOut.test')])
  /* a frame at a time is what reading a frame costs */
  for (const frame of frames) {
    expect(frame.html.length).toBeGreaterThan(0)
    await nextTurn()
  }
  expect(said()).toHaveLength(1)
})

/** Enough other frames to take all the room there is for written out HTML. */
function crowdOut() {
  for (let at = 0; at < 12; at++) frameOf(`other${at}`)
}
