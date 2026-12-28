// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Frame, WireCanvas } from '../shared/types'
import { api } from '../src/lib/api'
import { openEditorSession } from '../src/lib/editorSession'
import { getIdentity } from '../src/lib/identity'
import { beginLocalEdit, resetLocalEdits } from '../src/lib/localEdits'
import { frameHtmlReady } from '../src/lib/pages'
import { useStore } from '../src/lib/store'
import { startViewportReads } from '../src/lib/viewportReads'
import { until } from './support/until'

/* Reading frames again as the room says they have changed (src/lib/viewportReads.ts), with the server played by the
   test: what it has of the frame, and when it answers a read. */

const read: Frame = {
  id: 'f1',
  canvasId: 'c1',
  name: 'Card',
  x: 0,
  y: 0,
  width: 100,
  height: 100,
  html: '<p>One</p>',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
}

/** the frame as the server has it */
let stored: { html: string; updatedAt: number; rendered: number }
/** what a read waits for before it is answered */
let answers: Promise<void>
let reads: ReturnType<typeof startViewportReads>
const failed = vi.fn()

beforeEach(async () => {
  stored = { html: read.html, updatedAt: 1, rendered: 0 }
  answers = Promise.resolve()
  vi.stubGlobal('fetch', async () => {
    const view = { frameId: 'f1', kind: 'expanded', ...stored }
    await answers
    return Response.json({ version: 1, views: [view] })
  })
  openEditorSession('c1')
  useStore.getState().setCanvas({ id: 'c1', name: 'Canvas', frames: [read] } as unknown as WireCanvas)
  reads = startViewportReads('c1', { pages: new Map(), shown: new Map(), fromActor: false }, failed)
})
afterEach(() => {
  reads.stop()
  resetLocalEdits()
  failed.mockReset()
  vi.unstubAllGlobals()
})

const held = () => useStore.getState().canvas!.frames[0]!
const ready = () => frameHtmlReady(useStore.getState(), 'f1')
const type = (html: string) => useStore.getState().patchFrameLocal('f1', { html })

/** The server has another version of the frame, and the room says so. */
function changes(html: string, by = getIdentity().clientId, rendered = 0) {
  stored = { html, updatedAt: stored.updatedAt + 1, rendered }
  const { html: _left, ...fields } = { ...read, ...stored }
  reads.roomFrame(fields, by)
}

describe('a save of this tab', () => {
  it.each(['the room', 'its answer'])('leaves the frame open for edits when %s comes first', async (first) => {
    type('<p>Two</p>')
    const answered = beginLocalEdit('f1')
    if (first === 'its answer') answered(2)
    changes('<p title="as the server wrote it">Two</p>')
    expect(ready()).toBe(true)
    answered(2)
    expect(ready()).toBe(true)
    expect(held()).toMatchObject({ html: '<p>Two</p>', updatedAt: 2 })
    await until(() => held().html === stored.html)
  })

  it('is told from the others that are on their way', async () => {
    const [first, second] = [beginLocalEdit('f1'), beginLocalEdit('f1')]
    changes('<p>Two</p>')
    changes('<p>Three</p>')
    first(2)
    expect(ready()).toBe(true)
    expect(held().updatedAt).toBe(2)
    second(3)
    expect(ready()).toBe(true)
    expect(held().updatedAt).toBe(3)
  })

  it('does not vouch for what something else has changed in its name', async () => {
    /* another tab of this browser, or the server for this person */
    changes('<p>Restored</p>')
    expect(ready()).toBe(false)
    await until(() => ready() && held().html === '<p>Restored</p>')

    const answered = beginLocalEdit('f1')
    changes('<p>Restored again</p>')
    changes('<p>Restored again</p><p>and edited</p>')
    answered(4)
    expect(ready()).toBe(false)
    await until(() => ready() && held().html === stored.html)
  })

  it('does not vouch for what the server has rendered since', async () => {
    const answered = beginLocalEdit('f1')
    changes('<p>Two, its component changed</p>', undefined, 5)
    answered(2)
    expect(ready()).toBe(false)
    await until(() => ready() && held().html === stored.html)
  })

  it('waits for somebody else’s change at once', async () => {
    const answered = beginLocalEdit('f1')
    changes('<p>Theirs</p>', 'someone')
    expect(ready()).toBe(false)
    answered()
    await until(() => ready() && held().html === '<p>Theirs</p>')
  })
})

it('shows the frame as it is soon after an edit was refused, and takes the next', async () => {
  let answer = () => {}
  answers = new Promise((resolve) => (answer = resolve))
  changes('<p>Theirs</p>', 'someone')
  type('<p>Mine</p>')
  await expect(api.updateFrame('f1', { html: '<p>Mine</p>' })).rejects.toThrow('still loading')
  answer()
  await until(() => ready() && held().html === '<p>Theirs</p>', { timeout: 2000 })
})

describe('reads that bring nothing', () => {
  const nextRead = async () => {
    const before = vi.mocked(fetch).mock.calls.length
    await until(() => vi.mocked(fetch).mock.calls.length > before)
  }

  it('are not given up where an edit made here overtook each of them', async () => {
    vi.stubGlobal('fetch', vi.fn(fetch))
    for (const word of ['a', 'b', 'c', 'd', 'e']) {
      let answer = () => {}
      answers = new Promise((resolve) => (answer = resolve))
      const asked = nextRead()
      changes(`<p>${word}</p>`, 'someone')
      await asked
      const answered = beginLocalEdit('f1')
      answer()
      await new Promise((resolve) => setTimeout(resolve, 20))
      answered()
    }
    await until(() => ready() && held().html === '<p>e</p>')
    expect(failed).not.toHaveBeenCalled()
  })

  it('are given up where they never are of the version the room names', async () => {
    changes('<p>Theirs</p>', 'someone')
    stored.updatedAt = 1
    await until(() => failed.mock.calls.length)
  })
})
