import { EventEmitter, once } from 'node:events'
import type { Response } from 'express'
import { expect, it, vi } from 'vitest'
import { sendCanvas } from '../server/canvas/canvasJson.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Canvas, Frame } from '../shared/types.ts'

function slowClient(pauseAt = 1, compose = false) {
  const events = new EventEmitter()
  const ready = once(events, 'written')
  const res = Object.assign(events, {
    req: { method: 'GET', get: () => (compose ? undefined : '1') },
    closed: false,
    chunks: [] as Uint8Array[],
    type() {},
    write(bytes: Uint8Array) {
      this.chunks.push(bytes)
      if (this.chunks.length !== pauseAt) return true
      events.emit('written')
      return false
    },
    end(tail: string) {
      this.chunks.push(Buffer.from(tail))
    },
    close() {
      this.closed = true
      events.emit('close')
    },
  })
  return { res, ready, response: res as unknown as Response }
}

it('waits for drain, releases disconnected readers and sends the original frame even after an edit', async () => {
  const html = '<p>' + 'large'.repeat(120_000) + '</p>'
  const frame = { id: 'original', name: 'First', canvasId: 'c', html } as Frame
  const canvas = { id: 'c', name: 'Canvas', frames: [frame] } as Canvas
  const a = slowClient()
  const b = slowClient()
  const first = sendCanvas(a.response, canvas)
  const second = sendCanvas(b.response, canvas)
  await Promise.all([a.ready, b.ready])
  const refused = {
    req: a.res.req,
    set() {
      return this
    },
    status(code: number) {
      return { json: () => code }
    },
  }
  expect(await sendCanvas(refused as unknown as Response, canvas)).toBe(503)
  b.res.close()
  await second
  expect(b.res.chunks).toHaveLength(1)

  const third = slowClient()
  const replacement = sendCanvas(third.response, canvas)
  await third.ready
  third.res.close()
  await replacement
  frame.html = 'edited'
  frame.name = 'Changed'
  expect(a.res.chunks).toHaveLength(1)
  a.res.emit('drain')
  await first
  const result = JSON.parse(Buffer.concat(a.res.chunks).toString()) as Canvas
  expect(result.frames).toEqual([{ id: 'original', canvasId: 'c', name: 'First', html }])
})

it.each([true, false])('continues an open stream after another download times out (compose: %s)', async (compose) => {
  const large = 'a'.repeat(600_000)
  const css = 'button { color: var(--brand) }'
  const button = {
    ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
    template: '<button>Save</button>',
    css,
  }
  const html = '<button data-doop-instance="cbutton001">Save</button>'
  const canvas = {
    id: 'first',
    components: [button],
    tokens: [{ name: '--brand', type: 'color', value: '#ff0000', order: 0, updatedAt: 1, updatedBy: 'Ada' }],
    frames: [
      { id: 'large', canvasId: 'first', html: large },
      { id: 'button', canvasId: 'first', html },
    ],
  } as Canvas
  const other = { id: 'second', frames: [{ id: 'other', canvasId: 'second', html: large }] } as Canvas
  const a = slowClient(2, compose)
  const b = slowClient()
  const first = sendCanvas(a.response, canvas)
  const second = sendCanvas(b.response, other)
  await Promise.all([a.ready, b.ready])

  // A has sent a header and one frame. Its remaining frame must still
  // match the old resources even if B's deadline replaces their worker.
  canvas.tokens![0]!.value = '#0000ff'
  canvas.components![0] = { ...button, css: 'button { color: green }' }
  const deadline = new AbortController()
  const expired = new Error('worker deadline')
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => {
    queueMicrotask(() => deadline.abort(expired))
    return deadline.signal
  })
  try {
    b.res.emit('drain')
    await expect(second).rejects.toBe(expired)
  } finally {
    timeout.mockRestore()
    a.res.emit('drain')
  }
  await first
  expect(b.res.chunks).toHaveLength(1)
  const result = JSON.parse(Buffer.concat(a.res.chunks).toString()) as Canvas
  expect(result.frames.map((frame) => frame.id)).toEqual(['large', 'button'])
  expect(result.frames[0]!.html).toBe(large)
  const last = result.frames[1]!.html
  expect(last).toContain(html)
  expect(last.includes(css)).toBe(compose)
  expect(last.includes('--brand:#ff0000')).toBe(compose)
})
