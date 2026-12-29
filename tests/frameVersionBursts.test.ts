import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as actions from '../server/canvas/actions.ts'
import { AGENT_VERSION_MS } from '../server/canvas/actions.ts'
import { store } from '../server/canvas/store.ts'
import type { Canvas } from '../shared/types.ts'
import { filedVersions } from './support/persistStandIn.ts'
import { streamChunk } from './support/streamChunk.ts'

/* The burst rules live in the action layer; persistence is mocked so the
 * test can read which states were filed, in order. */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/agents/resident.ts', () => ({ onFeedback: () => {} }))
vi.mock('../server/canvas/distill.ts', () => ({ onDecision: () => {} }))

const CANVAS: Canvas = { id: 'c1', name: 'Bursts', ownerId: 'owner-1', createdAt: 0, updatedAt: 0, frames: [] }

/* a big shared wrapper: two different designs that keep it still share well
   over half their text at the start and the end */
const STYLE = `<style>${'body{margin:0;font-family:sans-serif}\n'.repeat(40)}</style>`
const doc = (body: string) => `<!doctype html><html><head>${STYLE}</head><body>${body}</body></html>`

const agent = actions.resolveActor({ name: 'Claude', kind: 'agent' })

function filed(): string[] {
  return filedVersions.map((version) => version.html)
}

describe('frame history bursts', () => {
  beforeEach(() => {
    filedVersions.length = 0
    store.init([structuredClone(CANVAS)])
  })

  it('files every explicit replace, however much of the document it keeps', () => {
    const frame = actions.createFrame(CANVAS.id, { name: 'hero', html: doc('<h1>One</h1>') }, agent)!
    actions.updateFrame(frame.id, { html: doc('<h1>Two</h1>') }, agent, { replace: true })
    actions.updateFrame(frame.id, { html: doc('<h1>Three</h1>') }, agent, { replace: true })
    expect(filed()).toEqual([doc('<h1>One</h1>'), doc('<h1>Two</h1>')])
  })

  it('folds a tweak into the burst of the replace it follows', () => {
    const frame = actions.createFrame(CANVAS.id, { name: 'hero', html: doc('<h1>One</h1>') }, agent)!
    actions.updateFrame(frame.id, { html: doc('<h1>Two</h1>') }, agent, { replace: true })
    actions.updateFrame(frame.id, { html: doc('<h1>Two!</h1>') }, agent)
    actions.updateFrame(frame.id, { html: doc('<h1>Two!!</h1>') }, agent)
    expect(filed()).toEqual([doc('<h1>One</h1>')])
  })

  it('opens a burst when another actor takes over, tweak or not', () => {
    const frame = actions.createFrame(CANVAS.id, { name: 'hero', html: doc('<h1>One</h1>') }, agent)!
    const human = actions.resolveActor({ name: 'Vera', kind: 'user' })
    actions.updateFrame(frame.id, { html: doc('<h1>One!</h1>') }, human)
    expect(filed()).toEqual([doc('<h1>One</h1>')])
  })

  describe('an agent’s edits minutes apart', () => {
    let now = 1_000_000
    beforeEach(() => {
      now = 1_000_000
      vi.spyOn(Date, 'now').mockImplementation(() => now)
    })
    afterEach(() => vi.restoreAllMocks())

    it('files the state an edit replaced once 30 s have passed since the last version', () => {
      const frame = actions.createFrame(CANVAS.id, { name: 'hero', html: doc('<h1>One</h1>') }, agent)!
      now += 5_000
      actions.updateFrame(frame.id, { html: doc('<h1>One!</h1>') }, agent)
      now += 10_000
      actions.updateFrame(frame.id, { html: doc('<h1>One!!</h1>') }, agent)
      now += AGENT_VERSION_MS
      actions.updateFrame(frame.id, { html: doc('<h1>One!!!</h1>') }, agent)
      expect(filed()).toEqual([doc('<h1>One</h1>'), doc('<h1>One!!</h1>')])
    })

    it('makes an edit after a stream undoable, and files no chunk of the stream itself', async () => {
      const frame = actions.createFrame(CANVAS.id, { name: 'hero' }, agent)!
      await streamChunk(frame.id, `<!doctype html><html><head>${STYLE}</head><body>`, agent, { start: true })
      now += 40_000
      await streamChunk(frame.id, '<h1>Streamed</h1>', agent)
      now += 40_000
      await streamChunk(frame.id, '</body></html>', agent, { done: true })
      expect(filed()).toEqual([])
      const streamed = store.getFrame(frame.id)!.html
      now += 60_000
      actions.updateFrame(frame.id, { html: streamed.replace('Streamed', 'Edited') }, agent)
      expect(filed()).toEqual([streamed])
    })

    it('keeps a person’s tweaks in one burst while they keep editing', () => {
      const human = actions.resolveActor({ name: 'Vera', kind: 'user' })
      const frame = actions.createFrame(CANVAS.id, { name: 'hero', html: doc('<h1>One</h1>') }, human)!
      actions.updateFrame(frame.id, { html: doc('<h1>Two</h1>') }, human, { replace: true })
      now += 60_000
      actions.updateFrame(frame.id, { html: doc('<h1>Two!</h1>') }, human)
      now += 60_000
      actions.updateFrame(frame.id, { html: doc('<h1>Two!!</h1>') }, human)
      expect(filed()).toEqual([doc('<h1>One</h1>')])
    })
  })
})
