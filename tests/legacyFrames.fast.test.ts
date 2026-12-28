import { setImmediate as nextTurn } from 'node:timers/promises'
import { setResidentSource, unloadHtml } from '../server/canvas/frames/frameHtml.ts'
import type { SourceHtml } from '../shared/frameHtml.ts'
import { beforeEach, describe, expect, it } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { Actor, Canvas, Frame } from '../shared/types.ts'
import {
  legacyFrame,
  rememberTokens,
  legacyRestyles,
  type SentFrames,
  type SharedChange,
} from '../server/canvas/frames/legacyFrames.ts'

/**
 * What a shared-style change sends to connections that cannot compose: the frames whose
 * composed document it altered, found without composing the ones it cannot reach.
 */

const token = (name: string, value: string): DesignToken => ({
  name,
  type: 'color',
  value,
  order: 0,
  updatedAt: 0,
  updatedBy: 't',
})
const button = {
  id: 'cbutton',
  name: 'Button',
  template: '<b data-doop-part="a"></b>',
  head: [],
} as unknown as ComponentDef
const frame = (id: string, html: string) => ({ id, canvasId: 'c', name: id, html }) as Frame

let canvas: Canvas
let viewers: { sent: SentFrames }[]

/** every viewer has been sent every frame, as an init does */
function sendAll() {
  for (const viewer of viewers) for (const f of canvas.frames) viewer.sent.set(f.id, legacyFrame(canvas, f).key)
}

const actor = { kind: 'user', name: 'Ada', color: 'blue' } as const
const delivered: { frame: Frame; to: typeof viewers; actor: Actor }[] = []
const streaming = new Set<string>()
const enqueue = legacyRestyles({
  canvas: () => canvas,
  viewers: () => viewers,
  streaming: (id) => streaming.has(id),
  send: (frame, to, actor) => delivered.push({ frame, to, actor }),
  failed: () => {
    throw new Error('Unexpected worker failure')
  },
})
async function restyled(change: SharedChange) {
  await enqueue(canvas.id, change, actor)
  return delivered.splice(0).map((entry) => [entry.frame.id, entry.to.length])
}

beforeEach(() => {
  delivered.length = 0
  streaming.clear()
  canvas = {
    id: 'c',
    name: 'c',
    createdAt: 0,
    updatedAt: 0,
    tokens: [token('--ink', '#111'), token('--text', 'var(--ink)'), token('--brand', 'blue'), token('--idle', 'red')],
    components: [{ ...button, css: '.btn{color:var(--brand)}' }],
    frames: [
      frame('direct', '<p style="color:var(--ink)">a</p>'),
      frame('aliased', '<p style="color:var(--text)">a</p>'),
      frame('instance', '<b data-doop-instance="cbutton" data-doop-rev="1"></b>'),
      frame('plain', '<p>nothing shared</p>'),
    ],
  } as Canvas
  viewers = [{ sent: new Map() }, { sent: new Map() }]
  rememberTokens(canvas)
  sendAll()
})

const setToken = (name: string, value: string) => {
  canvas.tokens = canvas.tokens!.map((entry) => (entry.name === name ? { ...entry, value } : entry))
}

describe('legacy restyles', () => {
  it('sends the frames naming a changed token, an alias of it included, to every viewer once', async () => {
    setToken('--ink', '#222')
    expect(await restyled({ tokens: true })).toEqual([
      ['direct', 2],
      ['aliased', 2],
    ])
    /* they hold it now */
    expect(await restyled({ tokens: true })).toEqual([])
  })

  it('reaches a frame through the rules of a component it uses', async () => {
    setToken('--brand', 'green')
    expect(await restyled({ tokens: true })).toEqual([['instance', 2]])
  })

  it('sends nothing for a token nothing names', async () => {
    setToken('--idle', 'orange')
    expect(await restyled({ tokens: true })).toEqual([])
  })

  it('sends the frames using a component whose rules changed, and no others', async () => {
    canvas.components = [{ ...button, css: '.btn{color:var(--brand);padding:4px}' }]
    expect(await restyled({ componentId: 'cbutton' })).toEqual([['instance', 2]])
  })

  it('carries the composed document', async () => {
    setToken('--ink', '#222')
    await enqueue(canvas.id, { tokens: true }, actor)
    const [first] = delivered
    expect(first!.frame.html).toContain('--ink:#222')
    expect(canvas.frames[0]!.html).not.toContain('data-doop-tokens')
  })

  it('leaves out a frame a viewer was never sent with its HTML', async () => {
    viewers[1]!.sent.delete('direct')
    setToken('--ink', '#222')
    expect(await restyled({ tokens: true })).toEqual([
      ['direct', 1],
      ['aliased', 2],
    ])
  })

  it('looks at every token-using frame when the themes change', async () => {
    canvas.tokenThemes = ['dark']
    canvas.tokens = canvas.tokens!.map((entry) =>
      entry.name === '--idle' ? { ...entry, themes: { dark: 'black' } } : entry,
    )
    /* a theme block now rides with every token a frame names */
    expect((await restyled({ tokens: true })).map(([id]) => id)).toEqual(['direct', 'aliased', 'instance'])
  })

  it('coalesces multiple edits before reading any frame and keeps the actor of each change', async () => {
    const other = { ...actor, name: 'Bob' }
    let reads = 0
    const instance = canvas.frames[2]!
    const html = instance.html
    setResidentSource(
      instance,
      html as SourceHtml,
      () => {
        reads++
        return html
      },
      html.length,
    )
    const change = { componentId: button.id }
    canvas.components![0]!.css = '.btn{color:red}'
    const ready = enqueue(canvas.id, change, actor)
    canvas.components![0]!.css = '.btn{color:orange}'
    expect(enqueue(canvas.id, change, actor)).toBe(ready)
    setToken('--ink', 'black')
    expect(enqueue(canvas.id, { tokens: true }, other)).toBe(ready)
    expect(reads).toBe(0)
    expect(delivered).toHaveLength(0)
    await ready
    expect(reads).toBe(1)
    expect(delivered.map(({ frame, actor }) => [frame.id, actor.name])).toEqual([
      ['direct', 'Bob'],
      ['aliased', 'Bob'],
      ['instance', 'Ada'],
    ])
    expect(delivered[2]!.frame.html).toContain('.btn{color:orange}')
  })

  it('discards a superseded worker result and revisits the batch with both changes', async () => {
    setToken('--ink', 'red')
    const ready = enqueue(canvas.id, { tokens: true }, actor)
    // The queue submits on its first immediate. This immediate runs before
    // worker IO can deliver that answer, regardless of worker startup time.
    await nextTurn()
    expect(delivered).toEqual([])
    setToken('--ink', 'orange')
    expect(enqueue(canvas.id, { tokens: true }, actor)).toBe(ready)
    canvas.components![0]!.css = '.btn{color:navy}'
    expect(enqueue(canvas.id, { componentId: button.id }, actor)).toBe(ready)
    await ready
    expect(delivered.map(({ frame }) => frame.id).sort()).toEqual(['aliased', 'direct', 'instance'])
    for (const { frame: f } of delivered) {
      expect(f.html).toBe(
        legacyFrame(
          canvas,
          canvas.frames.find((current) => current.id === f.id)!,
        ).frame.html,
      )
    }
  })

  it('rechecks membership, the latest sent key and metadata after the worker answers', async () => {
    setToken('--ink', 'red')
    const departed = viewers[1]!
    const before = new Map(departed.sent)
    const ready = enqueue(canvas.id, { tokens: true }, actor)
    await nextTurn()
    viewers.pop()
    canvas.frames[0]!.name = 'Moved'
    const other = canvas.frames[1]!
    viewers[0]!.sent.set(other.id, legacyFrame(canvas, other).key)
    await ready
    expect(departed.sent).toEqual(before)
    expect(delivered).toHaveLength(1)
    expect(delivered[0]!.to).toEqual(viewers)
    expect(delivered[0]!.frame.name).toBe('Moved')
  })

  it('stops when the last legacy viewer leaves mid-batch', async () => {
    setToken('--ink', 'red')
    const ready = enqueue(canvas.id, { tokens: true }, actor)
    await nextTurn()
    viewers = []
    await ready
    expect(delivered).toEqual([])
    expect(enqueue(canvas.id, { componentId: button.id }, actor)).toBeUndefined()
  })

  it('never replays stale HTML after a frame edit, deletion, eviction or stream start', async () => {
    canvas.frames.push(frame('stream', canvas.frames[0]!.html))
    sendAll()
    const before = new Map(viewers[0]!.sent)
    setToken('--ink', 'red')
    setToken('--brand', 'red')
    const ready = enqueue(canvas.id, { tokens: true }, actor)
    await nextTurn()
    canvas.frames[0]!.html = '<i>new</i>'
    unloadHtml(canvas.frames[1]!)
    canvas.frames.splice(2, 1)
    streaming.add('stream')
    await ready
    expect(delivered).toEqual([])
    expect(viewers[0]!.sent).toEqual(before)
  })

  it('yields between bounded batches and finishes a large canvas without duplicate sends', async () => {
    canvas.frames = Array.from({ length: 160 }, (_, i) => frame('f' + i, '<p style="color:var(--ink)">Hi</p>'))
    sendAll()
    setToken('--ink', 'lime')
    let reads = 0
    for (const f of canvas.frames) {
      const html = f.html
      setResidentSource(
        f,
        html as SourceHtml,
        () => {
          reads++
          return html
        },
        html.length,
      )
    }
    const ready = enqueue(canvas.id, { tokens: true }, actor)
    await nextTurn()
    expect(reads).toBeGreaterThan(0)
    expect(reads).toBeLessThan(canvas.frames.length)
    await ready
    expect(delivered.map(({ frame }) => frame.id)).toEqual(canvas.frames.map((f) => f.id))
  })

  it('finishes a batch when the stylesheet alone fills the reply budget', async () => {
    canvas.frames = Array.from({ length: 4 }, (_, i) => frame('f' + i, canvas.frames[2]!.html))
    sendAll()
    let reads = 0
    const css = '.btn{color:orange}' + ' '.repeat(512 * 1024)
    Object.defineProperty(canvas.components![0]!, 'css', {
      get() {
        reads++
        return css
      },
    })
    await enqueue(canvas.id, { componentId: button.id }, actor)
    expect(delivered.map(({ frame }) => frame.id)).toEqual(canvas.frames.map((f) => f.id))
    expect(reads).toBe(1)
  })

  it('keeps concurrent rooms separate and refreshes a snapshot when another edit arrives', async () => {
    const rooms = ['red', 'blue'].map((color) => {
      const room = {
        ...canvas,
        id: color,
        components: [{ ...button, css: color }],
        frames: Array.from({ length: 80 }, (_, i) => frame('f' + i, canvas.frames[2]!.html)),
      }
      const viewer = { sent: new Map(room.frames.map((frame) => [frame.id, ''])) }
      const received = new Map<string, string>()
      const queue = legacyRestyles({
        canvas: () => room,
        viewers: () => [viewer],
        streaming: () => false,
        send(frame) {
          received.set(frame.id, frame.html)
          if (received.size === 1 && room.components[0]!.css === 'red') {
            room.components[0]!.css = 'orange'
            void queue(room.id, { componentId: button.id }, actor)
          }
        },
        failed: () => {
          throw new Error('Unexpected worker failure')
        },
      })
      return { room, received, done: queue(room.id, { componentId: button.id }, actor) }
    })
    await Promise.all(rooms.map(({ done }) => done!))
    for (const { room, received } of rooms) {
      expect(received.size).toBe(room.frames.length)
      for (const f of room.frames) expect(received.get(f.id)).toBe(legacyFrame(room, f).frame.html)
    }
  })
})
