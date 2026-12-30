import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Canvas, Frame, ServerMessage } from '../shared/types.ts'

/* every write the store asks the database for, in order */
const writes = vi.hoisted(() => [] as string[])

vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    saveCanvas: (_rows, c) => void writes.push(`canvas:${c.id}`),
    deleteCanvas: (id) => void writes.push(`delete-canvas:${id}`),
    saveFrame: (f, now) => void writes.push(`frame:${f.id}${now ? ':now' : ''}`),
    deleteFrame: (id) => void writes.push(`delete-frame:${id}`),
    saveComponent: (_canvasId, def) => void writes.push(`component:${def.id}@${def.rev}`),
    deleteComponent: (_canvasId, id) => void writes.push(`delete-component:${id}`),
    saveToken: (_rows, _canvasId, token) => void writes.push(`token:${token.name}=${token.value}`),
    deleteToken: (_rows, _canvasId, name) => void writes.push(`delete-token:${name}`),
    saveGuideline: (_rows, _canvasId, doc) => void writes.push(`guideline:${doc.name}=${doc.markdown}`),
    saveMember: async () => void writes.push('member'),
    deleteMember: async () => void writes.push('delete-member'),
  }),
)

import { wire } from '../server/canvas/actions/effects.ts'
import { blankComponent } from '../server/canvas/components/components.ts'
import * as t from '../server/db/schema.ts'
import { RowBatch } from '../server/db/writes/rowBatch.ts'
import { savepoint, storeRow, transaction, WriteBoundaryError } from '../server/db/writes/journal.ts'
import { copyPage } from '../server/canvas/canvasCopies.ts'
import * as guidelines from '../server/canvas/canvasGuidelines.ts'
import * as settings from '../server/canvas/canvasSettings.ts'
import { store } from '../server/canvas/store.ts'
import { canvasPages } from '../shared/pages.ts'
import { stubEnv, unstubAllEnvs } from './envStub.ts'

let canvas: Canvas
let frame: Frame

beforeEach(() => {
  canvas = store.createCanvas('journal')
  frame = store.createFrame(canvas.id, { name: 'One', html: '<p>one</p>' }, 'Ada')!
  writes.length = 0
})

afterEach(() => {
  unstubAllEnvs()
})

/** The canvas's tokens with these at the values given; one without a value goes. */
function writeTokens(values: Record<string, string | undefined>, updatedBy = 'Ada') {
  const color = { type: 'color' as const, order: 1, updatedAt: 1, updatedBy }
  const others = store.getTokens(canvas.id).filter(({ name }) => !(name in values))
  const given = Object.entries(values).flatMap(([name, value]) =>
    value === undefined ? [] : [{ ...color, name, value }],
  )
  store.setTokens(canvas.id, [...others, ...given], [])
}

const refuse = (work: () => void) =>
  expect(() =>
    transaction(() => {
      work()
      throw new Error('refused')
    }),
  ).toThrow('refused')

describe('a store write inside a transaction', () => {
  it('changes memory at once and reaches the database only at the commit', () => {
    transaction(() => {
      store.updateFrame(frame.id, { html: '<p>two</p>' }, 'Ada')
      expect(store.getFrame(frame.id)!.html).toBe('<p>two</p>')
      expect(writes).toEqual([])
    })
    expect(writes).toEqual([`canvas:${canvas.id}`, `frame:${frame.id}`])
  })

  it('writes a row once however often the transaction changed it', () => {
    transaction(() => {
      const made = store.createFrame(canvas.id, { name: 'Two' }, 'Ada')!
      store.updateFrame(made.id, { html: '<p>a</p>' }, 'Ada')
      store.updateFrame(made.id, { html: '<p>b</p>' }, 'Ada')
      store.updateFrame(frame.id, { x: 5 }, 'Ada')
    })
    expect(writes.filter((write) => write.startsWith('canvas:'))).toHaveLength(1)
    expect(writes.filter((write) => write.startsWith('frame:'))).toHaveLength(2)
  })

  it('never writes a frame the same transaction went on to delete', () => {
    let id = ''
    transaction(() => {
      id = store.createFrame(canvas.id, { name: 'Gone' }, 'Ada')!.id
      store.deleteFrame(id)
    })
    expect(writes).not.toContain(`frame:${id}:now`)
    expect(writes).toContain(`delete-frame:${id}`)
  })

  it('stores only the definition a component ended the transaction with', () => {
    const def = blankComponent({ name: 'Button', by: 'Ada' })
    transaction(() => {
      store.saveComponent(canvas.id, def)
      store.saveComponent(canvas.id, { ...def, rev: 1 })
      store.saveComponent(canvas.id, { ...def, rev: 2 })
    })
    expect(writes.filter((write) => write.startsWith('component:'))).toEqual([`component:${def.id}@2`])
  })
})

describe('a transaction that is refused', () => {
  it('puts a frame back whole: its html, size, stamp and author, and stores nothing', () => {
    const before = { ...frame }
    refuse(() => {
      store.updateFrame(frame.id, { html: '<p>two</p>', width: 900, rotation: 12 }, 'Grace')
      store.updateFrame(frame.id, { name: 'Renamed' }, 'Grace')
    })
    expect({ ...store.getFrame(frame.id)! }).toEqual(before)
    expect(store.getFrame(frame.id)).toBe(frame)
    expect(writes).toEqual([])
  })

  it('takes a created frame away again and brings a deleted one back in its place', () => {
    const second = store.createFrame(canvas.id, { name: 'Two' }, 'Ada')!
    const order = canvas.frames.map((entry) => entry.id)
    refuse(() => {
      store.createFrame(canvas.id, { name: 'Three' }, 'Ada')
      store.deleteFrame(frame.id)
    })
    expect(canvas.frames.map((entry) => entry.id)).toEqual(order)
    expect(store.getFrame(frame.id)).toBe(frame)
    expect(store.getFrame(second.id)).toBe(second)
  })

  it('puts back the definition a save replaced, and a component that was removed', () => {
    const def = blankComponent({ name: 'Button', by: 'Ada' })
    const other = blankComponent({ name: 'Card', by: 'Ada' })
    store.saveComponent(canvas.id, def)
    store.saveComponent(canvas.id, other)
    refuse(() => {
      store.saveComponent(canvas.id, { ...def, rev: 3 })
      store.deleteComponent(canvas.id, other.id)
      store.saveComponent(canvas.id, blankComponent({ name: 'New', by: 'Ada' }))
    })
    expect(store.getComponents(canvas.id)).toEqual([def, other])
    expect(store.getComponents(canvas.id)[0]).toBe(def)
  })

  it('leaves no page it added, and the tokens as they were, changed ones included', () => {
    const color = { type: 'color' as const, order: 1, updatedAt: 1 }
    const ink = { ...color, name: '--ink', value: '#111', updatedBy: 'Ada' }
    store.setTokens(canvas.id, [ink], ['dark'])
    const pages = canvasPages(canvas)
    refuse(() => {
      settings.setPages(canvas.id, [...pages, { id: 'components', name: 'Components' }])
      store.setTokens(
        canvas.id,
        [
          { ...ink, value: '#222', updatedBy: 'Grace' },
          { ...color, name: '--paper', value: '#fff', updatedBy: 'Grace' },
        ],
        [],
      )
    })
    expect(canvasPages(canvas)).toEqual(pages)
    expect(store.getTokens(canvas.id)).toEqual([ink])
    expect(store.getTokenThemes(canvas.id)).toEqual(['dark'])
  })

  it('leaves the tokens and guides as they were when it deleted some and then changed others', () => {
    writeTokens({ '--ink': '#111', '--old': '#999' })
    guidelines.setGuideline(canvas.id, 'colors', 'kept', 'Ada')
    guidelines.setGuideline(canvas.id, 'old', 'kept', 'Ada')
    const before = structuredClone([canvas.tokens, canvas.guidelines])
    refuse(() => {
      writeTokens({ '--old': undefined })
      guidelines.deleteGuideline(canvas.id, 'old')
      writeTokens({ '--ink': '#222' }, 'Grace')
      guidelines.setGuideline(canvas.id, 'colors', 'undone', 'Grace')
    })
    expect([canvas.tokens, canvas.guidelines]).toEqual(before)
  })

  it('undoes a new canvas and restores a deleted one', () => {
    let made = ''
    refuse(() => {
      made = store.createCanvas('never').id
      store.deleteCanvas(canvas.id)
    })
    expect(store.canvasIfLoaded(made)).toBeUndefined()
    expect(store.getCanvas(canvas.id)).toBe(canvas)
    expect(store.getFrame(frame.id)).toBe(frame)
  })

  it('leaves no row for a frame it made and changed after awaiting', async () => {
    let made = ''
    await expect(
      transaction(async () => {
        made = store.createFrame(canvas.id, { name: 'New', html: '<p>a</p>' }, 'Ada')!.id
        await Promise.resolve()
        store.updateFrame(made, { html: '<p>b</p>' }, 'Ada')
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')
    expect(store.getFrame(made)).toBeUndefined()
    expect(writes.filter((write) => write.startsWith(`frame:${made}`))).toEqual([])
  })

  it('leaves no row for a frame it made when it undid a change of that frame before', async () => {
    await expect(
      transaction(async () => {
        const made = store.createFrame(canvas.id, { name: 'Made' }, 'Ada')!
        await Promise.resolve()
        const before = savepoint()
        store.updateFrame(made.id, { x: 5 }, 'Ada')
        before.undo()
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')
    expect(writes).toEqual([])
  })

  it('stores a frame that was there before back once, after every undo has run', async () => {
    await expect(
      transaction(async () => {
        store.updateFrame(frame.id, { html: '<p>two</p>' }, 'Ada')
        await Promise.resolve()
        store.updateFrame(frame.id, { html: '<p>three</p>' }, 'Ada')
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')
    expect(store.getFrame(frame.id)!.html).toBe('<p>one</p>')
    expect(writes.filter((write) => write.startsWith(`frame:${frame.id}`))).toEqual([`frame:${frame.id}`])
  })
})

describe('an undo and a write someone else made meanwhile', () => {
  /** An operation that awaits after `work` and is refused then, when told to be. */
  function refusedLater(work: () => void) {
    let refuse = () => {}
    const waiting = new Promise<void>((resolve) => (refuse = resolve))
    const operation = transaction(async () => {
      work()
      await waiting
      throw new Error('refused')
    })
    return async () => {
      refuse()
      await expect(operation).rejects.toThrow('refused')
    }
  }

  it('takes back the design of a frame and leaves the move made since, stored and told anew', async () => {
    const heard: ServerMessage[] = []
    wire(
      (_canvasId, message) => void heard.push(message),
      () => {},
    )
    const { width } = frame
    const refuse = refusedLater(() =>
      store.updateFrame(frame.id, { html: '<p>mine</p>', name: 'Mine', width: width + 1 }, 'Ada'),
    )
    transaction(() => store.updateFrame(frame.id, { x: 700, y: 40 }, 'Grace'))
    const moved = { ...frame }
    writes.length = 0
    await refuse()
    expect(frame).toEqual({
      ...moved,
      html: '<p>one</p>',
      name: 'One',
      width,
      /* newer than the version with the design, which some have seen */
      updatedAt: expect.any(Number),
    })
    expect(frame).toMatchObject({ x: 700, y: 40, updatedBy: 'Grace' })
    expect(frame.updatedAt).toBeGreaterThan(moved.updatedAt)
    expect(writes).toEqual([`frame:${frame.id}`])
    expect(heard).toMatchObject([
      { type: 'frame:updated', frame: { html: '<p>one</p>', x: 700 }, actor: { name: 'Grace' } },
    ])
  })

  it('takes back its own page, guide and token, and leaves what was added to the lists since', async () => {
    const [home] = canvasPages(canvas)
    const guide = (id: string) => ({ id, pageId: home!.id, axis: 'v' as const, at: 10 })
    transaction(() => writeTokens({ '--ink': '#111' }))
    const refuse = refusedLater(() => {
      settings.setPages(canvas.id, [
        { ...home!, name: 'Renamed' },
        { id: 'mine', name: 'Mine' },
      ])
      settings.setGuide(canvas.id, guide('mine'))
      writeTokens({ '--ink': '#222', '--mine': '#222' })
    })
    transaction(() => {
      settings.setPages(canvas.id, [...canvasPages(canvas), { id: 'theirs', name: 'Theirs' }])
      settings.setGuide(canvas.id, guide('theirs'))
      writeTokens({ '--theirs': '#333' }, 'Grace')
    })
    await refuse()
    expect(canvasPages(canvas).map(({ name }) => name)).toEqual([home!.name, 'Theirs'])
    expect(canvas.guides!.map(({ id }) => id)).toEqual(['theirs'])
    expect(store.getTokens(canvas.id).map(({ name, value }) => [name, value])).toEqual([
      ['--ink', '#111'],
      ['--theirs', '#333'],
    ])
  })

  it('leaves a page that was copied since, with its frames', async () => {
    const [home] = canvasPages(canvas)
    const refuse = refusedLater(() => settings.setPages(canvas.id, [{ ...home!, name: 'Renamed' }]))
    const copy = await transaction(() => copyPage(canvas.id, home!.id, 'Grace'))
    await refuse()
    expect(canvasPages(canvas)).toMatchObject([{ id: home!.id, name: home!.name }, { id: copy!.page.id }])
    expect(canvas.frames.map(({ pageId }) => pageId ?? home!.id)).toEqual([home!.id, copy!.page.id])
  })

  it('leaves a frame that was written again since, and stores it once more when it does go back', async () => {
    /* refused after an await during which another request wrote the same frame */
    await expect(
      transaction(async () => {
        store.updateFrame(frame.id, { html: '<p>mine</p>' }, 'Ada')
        await Promise.resolve()
        store.updateFrame(frame.id, { html: '<p>theirs</p>' }, 'Grace')
        throw new Error('refused')
      }),
    ).rejects.toThrow('refused')
    /* both writes were this transaction's here, so both go back */
    expect(store.getFrame(frame.id)!.html).toBe('<p>one</p>')
    /* a debounced write may have stored the frame while it awaited: the row is put right,
       once, after both undos */
    expect(writes).toEqual([`frame:${frame.id}`])

    writes.length = 0
    let release = () => {}
    const waiting = new Promise<void>((resolve) => (release = resolve))
    const mine = transaction(async () => {
      store.updateFrame(frame.id, { html: '<p>mine</p>' }, 'Ada')
      await waiting
      throw new Error('refused')
    })
    await Promise.resolve()
    /* someone else's request, committed while the first awaits */
    transaction(() => store.updateFrame(frame.id, { html: '<p>theirs</p>' }, 'Grace'))
    release()
    await expect(mine).rejects.toThrow('refused')
    expect(store.getFrame(frame.id)!.html).toBe('<p>theirs</p>')
    expect(store.getFrame(frame.id)!.updatedBy).toBe('Grace')
  })

  it('leaves a component that was saved again since', async () => {
    const def = blankComponent({ name: 'Button', by: 'Ada' })
    store.saveComponent(canvas.id, def)
    let release = () => {}
    const waiting = new Promise<void>((resolve) => (release = resolve))
    const mine = transaction(async () => {
      store.saveComponent(canvas.id, { ...def, rev: 1 })
      await waiting
      throw new Error('refused')
    })
    await Promise.resolve()
    const theirs = { ...def, rev: 2 }
    transaction(() => store.saveComponent(canvas.id, theirs))
    release()
    await expect(mine).rejects.toThrow('refused')
    expect(store.getComponents(canvas.id)).toEqual([theirs])
  })
})

describe('a commit whose rows are on their way', () => {
  it('saves and deletes as it was made, although an operation turned it round meanwhile and was undone', async () => {
    const [saved, removed] = ['Button', 'Card'].map((name) => blankComponent({ name, by: 'Ada' }))
    store.saveComponent(canvas.id, removed!)
    const deleted = store.createFrame(canvas.id, { name: 'Two' }, 'Ada')!
    writes.length = 0
    let land = () => {}
    vi.spyOn(RowBatch.prototype, 'store').mockReturnValueOnce(new Promise((resolve) => (land = resolve)))
    const first = transaction(async () => {
      storeRow(canvas.id, (rows) => rows.drop(t.canvases, { id: 'any row' }))
      store.updateFrame(frame.id, { x: 5 }, 'Ada')
      store.deleteFrame(deleted.id)
      store.saveComponent(canvas.id, saved!)
      store.deleteComponent(canvas.id, removed!.id)
    })
    let refuse = (_error: Error) => {}
    const later = transaction(async () => {
      await new Promise((resolve) => setImmediate(resolve))
      store.deleteFrame(frame.id)
      store.createFrame(canvas.id, { id: deleted.id, name: 'Two again' }, 'Ada')
      store.saveComponent(canvas.id, { ...saved!, rev: 1 })
      store.saveComponent(canvas.id, removed!)
      land()
      await new Promise((_resolve, reject) => (refuse = reject))
    })
    await first
    refuse(new Error('refused'))
    await expect(later).rejects.toThrow('refused')
    expect(writes.filter((write) => !write.startsWith('canvas:')).sort()).toEqual(
      [
        `frame:${frame.id}`,
        `delete-frame:${deleted.id}`,
        `component:${saved!.id}@${saved!.rev}`,
        `delete-component:${removed!.id}`,
      ].sort(),
    )
    vi.restoreAllMocks()
  })
})

describe('a savepoint', () => {
  it('takes back what followed it and keeps what came before', () => {
    transaction(() => {
      store.updateFrame(frame.id, { name: 'Kept' }, 'Ada')
      const before = savepoint()
      store.updateFrame(frame.id, { name: 'Undone' }, 'Ada')
      store.createFrame(canvas.id, { name: 'Undone too' }, 'Ada')
      before.undo()
    })
    expect(store.getFrame(frame.id)!.name).toBe('Kept')
    expect(canvas.frames).toHaveLength(1)
    expect(writes).toEqual([`canvas:${canvas.id}`, `frame:${frame.id}`])
  })

  it('leaves the rows of tokens and guides with the values that were kept', () => {
    transaction(() => {
      writeTokens({ '--ink': '#111' })
      guidelines.setGuideline(canvas.id, 'colors', 'kept', 'Ada')
      const before = savepoint()
      writeTokens({ '--ink': '#222', '--paper': '#fff' })
      guidelines.setGuideline(canvas.id, 'colors', 'undone', 'Ada')
      before.undo()
    })
    expect(store.getTokens(canvas.id).map(({ name, value }) => [name, value])).toEqual([['--ink', '#111']])
    expect(writes.filter((write) => !write.startsWith('canvas:'))).toEqual([
      'token:--ink=#111',
      'guideline:colors=kept',
    ])
  })
})

describe('a store write outside any boundary', () => {
  it('is refused when the check is set to throw, and allowed inside a transaction', () => {
    stubEnv('DOOP_WRITE_BOUNDARY', 'throw')
    expect(() => store.updateFrame(frame.id, { x: 1 }, 'Ada')).toThrow(WriteBoundaryError)
    expect(() => store.createCanvas('nope')).toThrow(WriteBoundaryError)
    expect(() => store.saveComponent(canvas.id, blankComponent({ name: 'B', by: 'Ada' }))).toThrow(WriteBoundaryError)
    expect(() => transaction(() => store.updateFrame(frame.id, { x: 1 }, 'Ada'))).not.toThrow()
    expect(store.getFrame(frame.id)!.x).toBe(1)
  })
})
