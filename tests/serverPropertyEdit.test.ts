import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import type { Actor, ServerMessage } from '../shared/types.ts'

/* A direct property edit stores the frame in a transaction of its own (server/canvas/frames/serverPropertyEdit.ts). Only then is it
   an operation: memory takes the change, and the rows that tell of it (its activity line) are stored. */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  return { db: drizzle(await migratedPglite(), { schema }) }
})

/* what happens while the edit's transaction commits, when nobody may write to the canvas any more */
const committing = vi.hoisted(() => ({ meanwhile: () => {} }))
vi.mock('../server/canvas/frames/propertyCommit.ts', async (original) => {
  const module = await original<typeof import('../server/canvas/frames/propertyCommit.ts')>()
  return {
    ...module,
    holdPropertyCommit: (canvasId: string) => {
      const release = module.holdPropertyCommit(canvasId)
      committing.meanwhile()
      return release
    },
  }
})

const { db } = await import('../server/db/index.ts')
const { frames } = await import('../server/db/schema.ts')
const persist = await import('../server/db/persist.ts')
const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
const { store } = await import('../server/canvas/store.ts')
const settings = await import('../server/canvas/canvasSettings.ts')
const actions = await import('../server/canvas/actions.ts')
const { restOn, transaction } = await import('../server/db/writes/journal.ts')
const { runPropertyWrite } = await import('../server/canvas/canvasWrites.ts')

const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const button: ComponentDef = {
  ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
  rev: 1,
  template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
  props: [{ name: 'label', type: 'text' }],
}

let heard: ServerMessage[]
beforeEach(() => {
  heard = []
  committing.meanwhile = () => {}
  actions.wire(
    (_canvasId, message) => void heard.push(message),
    () => {},
  )
  persist.restFramesThrough((canvasId) => (store.getCanvas(canvasId) ? store.getComponents(canvasId) : undefined))
})

/** A frame with one button on it, stored, and the edit of the button's label. */
async function placedButton() {
  const { canvas, frame } = await transaction(async () => {
    const canvas = store.createCanvas('Shop', 'ada')
    store.getCanvas(canvas.id)!.components = [button]
    persist.saveComponent(canvas.id, button, true)
    const html = '<main><doop-use component="cbutton001" id="abc123" label="Buy"></doop-use></main>'
    return { canvas, frame: actions.createFrame(canvas.id, { name: 'Page', html }, ada)! }
  })
  await persist.settleWrites((id) => store.getFrame(id))
  heard = []
  /* as a request does it: the answer rests on the canvas */
  const relabel = (value: string) =>
    transaction(async () => {
      restOn(canvas.id)
      return runPropertyWrite(
        frame,
        {
          type: 'set-component-property',
          requestId: `server:${Date.now()}:${value}`,
          canvasId: canvas.id,
          frameId: frame.id,
          baseVersion: frame.updatedAt,
          componentId: button.id,
          revision: button.rev,
          instanceId: 'abc123',
          property: 'label',
          expected: { kind: 'literal', value: 'Buy' },
          expectedValue: 'Buy',
          next: { kind: 'literal', value },
        },
        ada,
        'ada',
      )
    })
  const stored = async () => (await db.select().from(frames).where(eq(frames.id, frame.id)))[0]!
  const activity = async () => (await persist.readActivity(canvas.id, 50)).map((line) => line.message)
  return { canvas, frame, relabel, stored, activity }
}

it('is told to the room, with its activity line stored', async () => {
  const { frame, relabel, stored, activity } = await placedButton()
  expect(await relabel('Order')).toMatchObject({ kind: 'committed' })
  expect(frame.html).toContain('>Order</button>')
  expect(await stored()).toMatchObject({ html: expect.stringContaining('label="Order"'), updatedAt: frame.updatedAt })
  expect(heard.filter(({ type }) => type === 'frame:updated')).toHaveLength(1)
  expect(await activity()).toHaveLength(2)
})

it('stands, and the room sees it, when its activity line is not stored at first', async () => {
  const { frame, relabel, stored, activity } = await placedButton()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(RowBatch.prototype, 'store').mockRejectedValueOnce(new Error('database unavailable'))
  expect(await relabel('Order')).toMatchObject({ kind: 'committed' })
  vi.restoreAllMocks()
  expect(frame.html).toContain('>Order</button>')
  expect(await stored()).toMatchObject({ html: expect.stringContaining('label="Order"'), updatedAt: frame.updatedAt })
  expect(heard.filter(({ type }) => type === 'frame:updated')).toMatchObject([
    { frame: { id: frame.id, html: expect.stringContaining('>Order</button>') } },
  ])
  await vi.waitUntil(async () => (await activity()).length === 2)
})

/** The rows of the next operation wait, until Postgres refuses them. */
function refuseNextRows() {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let refuse = () => {}
  vi.spyOn(RowBatch.prototype, 'store').mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        refuse = () => reject(Object.assign(new Error('out of range'), { code: '22003' }))
      }),
  )
  return () => refuse()
}

it('stands when a change it was made on top of is refused', async () => {
  const { canvas, frame, relabel, stored, activity } = await placedButton()
  const refuse = refuseNextRows()
  const renamed = transaction(async () => settings.renameCanvas(canvas.id, 'Refused'))
  const edited = relabel('Order')
  await vi.waitUntil(() => frame.html.includes('>Order</button>'))
  refuse()
  await expect(renamed).rejects.toThrow('nothing was changed')
  expect(await edited).toMatchObject({ kind: 'committed' })
  vi.restoreAllMocks()
  expect(store.getCanvas(canvas.id)!.name).toBe('Shop')
  expect(frame.html).toContain('>Order</button>')
  expect((await stored()).html).toContain('label="Order"')
  expect(await activity()).toHaveLength(2)
})

it('leaves a change of the frame taken back that is refused while the edit is stored', async () => {
  const { frame, relabel } = await placedButton()
  const refuse = refuseNextRows()
  const renamed = expect(
    transaction(async () => actions.updateFrame(frame.id, { name: 'Refused' }, ada)),
  ).rejects.toThrow('nothing was changed')
  /* a save of the frame that was due already takes the new name with it */
  await persist.saveFrameNow(frame)
  committing.meanwhile = refuse
  const keepFrame = store.keepFrame.bind(store)
  const kept = vi.spyOn(store, 'keepFrame')
  let nameThen: string | undefined
  kept.mockImplementationOnce((...args) => {
    nameThen = frame.name
    return keepFrame(...args)
  })
  expect(await relabel('Order')).toMatchObject({ kind: 'committed' })
  await renamed
  vi.restoreAllMocks()
  expect(nameThen).toBe('Page')
  expect(frame.name).toBe('Page')
  expect(frame.html).toContain('>Order</button>')
})
