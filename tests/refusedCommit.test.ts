import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { and, eq } from 'drizzle-orm'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Canvas } from '../shared/types.ts'
import { woff2 } from './fontFiles.ts'

/*
 * What people are answered while a commit is on its way that Postgres then refuses: nobody hears
 * "done" of what is not stored, asking again does it, and it is charged once. The app's own routes, store
 * and allowance over an embedded Postgres; the test holds back each commit, and says how it ends.
 */
vi.mock('../server/db/index.ts', async () => {
  const { migratedPglite } = await import('./support/pgliteSnapshot.ts')
  const { drizzle } = await import('drizzle-orm/pglite')
  const schema = await import('../server/db/schema.ts')
  const { statementLogger: logger } = await import('../server/db/writes/lifecycle.ts')
  return { db: drizzle(await migratedPglite(), { schema, logger }) }
})

vi.mock('../server/env.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/env.ts')>()
  return { ...original, env: { ...original.env, RESIDENT_TASK_LIMIT: 2 } }
})

vi.mock('../server/workspaces/allowance.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../server/workspaces/allowance.ts')>()
  const { consumeResidentTask, refundResidentTask } = original
  return {
    ...original,
    consumeResidentTask: vi.fn(consumeResidentTask),
    refundResidentTask: vi.fn(refundResidentTask),
  }
})

const PNG = vi.hoisted(
  () => 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
)
vi.mock('../server/assets/storage.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/assets/storage.ts')>()),
  putObject: async () => {},
}))
vi.mock('../server/agents/imageGen.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/agents/imageGen.ts')>()),
  generateImage: async () => ({
    buf: Buffer.from(PNG, 'base64'),
    preview: { data: PNG, mime: 'image/jpeg' },
    billedTo: 'server',
  }),
}))

const { db } = await import('../server/db/index.ts')
const t = await import('../server/db/schema.ts')
const { user } = await import('../server/db/authSchema.ts')
const allowance = await import('../server/workspaces/allowance.ts')
const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
const { writeCounts } = await import('../server/db/writes/lifecycle.ts')
const persist = await import('../server/db/persist.ts')
const { store } = await import('../server/canvas/store.ts')
const actions = await import('../server/canvas/actions.ts')
const { restOn, transaction } = await import('../server/db/writes/journal.ts')
const { requestOperation } = await import('../server/http/middleware/operation.ts')
const { canvasRefusal, notSaved, undoRequest, workBudgetRefusal } = await import('../server/http/middleware/errors.ts')
const { routeErrorAnswer } = await import('../server/http/http.ts')
const { requireCanvas } = await import('../server/http/middleware/canvasAccess.ts')
const { canvas: canvasGate } = await import('../server/http/middleware/gates.ts')
const { buildMcpServer } = await import('../server/agents/mcp.ts')
const { execTool } = await import('../server/agents/resident/execTool.ts')
const { newRunState } = await import('../server/agents/resident/runState.ts')
const { runningJobOn } = await import('../server/integrations/storybook/jobs.ts')
const { storybookCanvasRouter } = await import('../server/integrations/storybook/routes.ts')
const { upsertSource } = await import('../server/integrations/storybook/sources.ts')
const { createWebhook } = await import('../server/integrations/webhooks.ts')
const { mountCanvasAssetRoutes } = await import('../server/assets/routes/assets.ts')
const { mountCanvasRoutes } = await import('../server/canvas/routes/canvases.ts')
const { mountCanvasMemberRoutes } = await import('../server/workspaces/routes/canvasMembers.ts')
const { mountCardRoutes } = await import('../server/canvas/routes/cards.ts')
const { mountCommentRoutes } = await import('../server/canvas/routes/comments.ts')
const { mountDesignRoutes } = await import('../server/canvas/routes/designTokens.ts')
const { mountFrameEditRoutes } = await import('../server/canvas/routes/frames.ts')
const { mountPageRoutes } = await import('../server/canvas/routes/pages.ts')
const { canvasPages } = await import('../shared/pages.ts')

let server: Server
let base = ''
let canvas: Canvas

/** the commits held back, each to be stored or refused; none are held while undefined */
let held: ((refusal?: Error) => void)[] | undefined

beforeAll(async () => {
  const app = express()
  app.use(express.json(), (req, _res, next) => {
    req.user = { id: 'ada', name: 'Ada' } as typeof req.user
    next()
  })
  app.use(requestOperation)
  for (const mount of [
    mountCanvasRoutes,
    mountCanvasMemberRoutes,
    mountCardRoutes,
    mountCommentRoutes,
    mountFrameEditRoutes,
    mountDesignRoutes,
    mountCanvasAssetRoutes,
    mountPageRoutes,
  ])
    mount(app)
  const helpers = { canvas: canvasGate, requireCanvas, takeImportSlot: () => true, undoRequest: () => {} }
  const storybook = storybookCanvasRouter(helpers)
  app.use('/api/canvases/:id/storybook', storybook)
  app.use(undoRequest, notSaved, workBudgetRefusal, canvasRefusal, routeErrorAnswer)
  server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`
  actions.wire(
    () => {},
    () => {},
  )
  persist.restFramesThrough((id) => (store.getCanvas(id) ? store.getComponents(id) : undefined))
  await db.insert(user).values({ id: 'mia', name: 'Mia', email: 'mia@doop.test' })

  const storeRows = RowBatch.prototype.store
  vi.spyOn(RowBatch.prototype, 'store').mockImplementation(async function (this: InstanceType<typeof RowBatch>) {
    if (held && !this.empty) {
      const refusal = await new Promise<Error | undefined>((resolve) => held!.push(resolve))
      if (refusal) throw refusal
    }
    await storeRows.call(this)
  })
})

afterAll(() => new Promise((resolve) => server.close(resolve)))

beforeEach(async () => {
  held = undefined
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await db.delete(t.residentUsage)
  canvas = await store.createStoredCanvas('Shop', 'ada')
})

const ask = async (method: string, path: string, body: object = {}) => {
  const file = Buffer.isBuffer(body)
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': file ? 'image/png' : 'application/json' },
    body: file ? new Uint8Array(body) : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
/** Ada's own agent calls a tool. */
const agent = async (name: string, input = {}) => {
  const client = new Client({ name: 'an agent', version: '1.0.0' })
  const [here, there] = InMemoryTransport.createLinkedPair()
  await buildMcpServer('Ada', 'ada').connect(there)
  await client.connect(here)
  const answer = await client.callTool({ name, arguments: { canvas_id: canvas.id, agent_name: 'Robo', ...input } })
  await client.close()
  return { status: answer.isError ? 503 : 200, body: answer as Record<string, unknown> }
}
const NOT_SAVED = { status: 503, body: { code: 'not_saved' } }
const refused = () => new Error('the database is shutting down')
/** how many commits (and other awaited writes) are on their way */
const onTheirWay = (count: number) => vi.waitUntil(() => writeCounts().awaited === count)
const used = async () => (await db.select().from(t.residentUsage))[0]?.used ?? 0
const home = () => canvasPages(canvas)[0]!
/** A change that is stored with the commit of its request. */
const guide = () => ask('PUT', `/canvases/${canvas.id}/guidelines/voice`, { title: 'Voice', markdown: 'Be brief' })

/** What two people do at once, and how it shows in the database that it is done. */
const twice: [what: string, prepare: () => Promise<[() => ReturnType<typeof ask>, () => Promise<unknown>]>][] = [
  [
    'renaming a canvas',
    async () => [
      () => ask('PATCH', `/canvases/${canvas.id}`, { name: 'Market' }),
      async () => (await db.select().from(t.canvases).where(eq(t.canvases.id, canvas.id)))[0]!.name === 'Market',
    ],
  ],
  [
    'sending a card',
    async () => {
      let sends = 0
      return [
        () => ask('POST', `/canvases/${canvas.id}/cards`, { title: 'Welcome', requestId: `press ${sends++ % 2}` }),
        async () => (await db.select().from(t.tasks).where(eq(t.tasks.canvasId, canvas.id))).length === 1,
      ]
    },
  ],
]

it.each(twice)('tells both people %s that it was not done, and does it when they ask again', async (_what, prepare) => {
  const [act, done] = await prepare()
  held = []
  const first = act()
  await vi.waitUntil(() => held!.length === 1)
  /* it finds the thing done already, and is not told so yet */
  const second = act()
  await Promise.race([second, onTheirWay(2)])
  held[0]!(refused())
  expect(await first).toMatchObject(NOT_SAVED)
  expect(await second).toMatchObject(NOT_SAVED)
  expect(await done()).toBe(false)

  held = undefined
  for (const again of [await act(), await act()]) expect(again.status).toBe(200)
  expect(await done()).toBe(true)
})

it('charges a card and a comment for an agent once they are stored, however often they are sent', async () => {
  const card = () => ask('POST', `/canvases/${canvas.id}/cards`, { title: 'Welcome', requestId: 'same' })
  const mention = { pageId: home().id, x: 1, y: 2, text: '@Designer make it larger' }
  const comment = () => ask('POST', `/canvases/${canvas.id}/comments`, mention)
  /* the card with its commit, the comment by itself */
  const refusedCard = async () => {
    held = []
    const answer = card()
    await vi.waitUntil(() => held!.length === 1)
    expect(await used()).toBe(1)
    held[0]!(refused())
    held = undefined
    return answer
  }
  const refusedComment = () => {
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(refused())
    return comment()
  }
  for (const [refusal, send, before] of [
    [refusedCard, card, 0],
    [refusedComment, comment, 1],
  ] as const) {
    for (let tries = 0; tries < 3; tries++) {
      expect(await refusal()).toMatchObject(NOT_SAVED)
      await vi.waitUntil(async () => (await used()) === before)
    }
    expect((await send()).status).toBe(200)
    expect(await used()).toBe(before + 1)
  }
  expect(await db.$count(t.comments, eq(t.comments.canvasId, canvas.id))).toBe(1)
})

const png = () => Buffer.from(PNG, 'base64')
const pictures = () => db.$count(t.assets, eq(t.assets.canvasId, canvas.id))
const webhooks = () => db.$count(t.webhooks, eq(t.webhooks.canvasId, canvas.id))
const webhook = { url: 'https://1.1.1.1/hook', events: ['comment.created'] }

/** What is stored as soon as it is asked for, not with the rest of its request, and how often it is there. */
const atOnce: [what: string, act: () => ReturnType<typeof ask>, stored: () => Promise<number>][] = [
  [
    'an invitation',
    () => ask('POST', `/canvases/${canvas.id}/members`, { email: 'mia@doop.test' }),
    () => db.$count(t.canvasMembers, eq(t.canvasMembers.canvasId, canvas.id)),
  ],
  [
    'a link open to everyone',
    () => ask('PATCH', `/canvases/${canvas.id}`, { linkAccess: 'edit' }),
    () => db.$count(t.canvases, and(eq(t.canvases.id, canvas.id), eq(t.canvases.linkAccess, 'edit'))),
  ],
  ['a pasted picture', () => ask('POST', `/canvases/${canvas.id}/assets`, png()), pictures],
  ["an agent's picture", () => agent('upload_asset', { data: PNG }), pictures],
  ['a generated picture', () => agent('generate_image', { prompt: 'A shop' }), pictures],
  [
    "a picture of Doop's own agent",
    async () => {
      const call = { type: 'tool_use' as const, id: 'call', name: 'generate_image', input: { prompt: 'A shop' } }
      const { is_error } = await execTool(call, canvas.id, actions.resolveActor({ kind: 'agent' }), newRunState())
      return { status: is_error ? 503 : 200, body: {} }
    },
    pictures,
  ],
  [
    'a font',
    () => agent('upload_font', { data: woff2({ family: 'Shop Sans' }).toString('base64') }),
    () => db.$count(t.fonts, eq(t.fonts.family, 'Shop Sans')),
  ],
  [
    'a copy of the canvas',
    () => agent('duplicate_canvas'),
    () => db.$count(t.canvases, eq(t.canvases.name, 'Shop copy')),
  ],
  ['a webhook', () => agent('create_webhook', webhook), webhooks],
  [
    'a webhook removed',
    async () => {
      const { info } = await createWebhook('ada', { ...webhook, agent: { canvasId: canvas.id, name: 'Robo' } })
      return agent('delete_webhook', { webhook_id: info.id })
    },
    async () => 1 - (await webhooks()),
  ],
  [
    'a report to the Doop team',
    () => agent('report_issue', { category: 'bug', message: 'The picture was upside down' }),
    () => db.$count(t.agentFeedback, eq(t.agentFeedback.canvasId, canvas.id)),
  ],
  [
    'a Storybook removed',
    async () => {
      const { id } = await upsertSource(canvas.id, 'https://shop.test/', [], 'ada')
      return ask('DELETE', `/canvases/${canvas.id}/storybook/sources/${id}`)
    },
    async () => 1 - (await db.$count(t.storybookSources, eq(t.storybookSources.canvasId, canvas.id))),
  ],
]

it.each(atOnce)('answers %s as done, though a style guide on its way then is refused', async (_what, act, stored) => {
  held = []
  const other = guide()
  await vi.waitUntil(() => held!.length === 1)
  const answer = act()
  await vi.waitUntil(stored)
  /* at its end: it waits for what is on its way */
  await onTheirWay(2)
  held[0]!(refused())
  expect(await other).toMatchObject(NOT_SAVED)
  expect((await answer).status).toBe(200)
  expect(await stored()).toBe(1)
})

const frames = () => `/canvases/${canvas.id}/frames`
const drawn = `<img src="data:image/png;base64,${PNG}">`
/** A change, and a save with a picture in it that somebody makes on top of it. */
const withPicture: [what: string, change: () => ReturnType<typeof ask>, save: () => ReturnType<typeof ask>][] = [
  [
    'of a new frame',
    () => ask('POST', frames(), { name: 'Home', html: '<p>Hello</p>' }),
    () => ask('PATCH', `/frames/${canvas.frames[0]!.id}`, { html: drawn }),
  ],
  [
    'on a new page',
    () => {
      const expectedPages = canvasPages(canvas)
      const pages = [...expectedPages, { id: 'sale', name: 'Sale' }]
      return ask('PUT', `/canvases/${canvas.id}/pages`, { pages, expectedPages })
    },
    () => ask('POST', frames(), { name: 'Home', pageId: 'sale', html: drawn }),
  ],
]

it.each(withPicture)(
  'does not answer a save %s that is refused as done for the picture in it',
  async (_what, change, save) => {
    held = []
    const first = change()
    await vi.waitUntil(() => held!.length === 1)
    const second = save()
    /* the picture is stored at once, the frame with its commit */
    await vi.waitUntil(pictures)
    await onTheirWay(2)
    held[0]!(refused())
    expect(await first).toMatchObject(NOT_SAVED)
    expect(await second).toMatchObject(NOT_SAVED)
    expect(canvas.frames).toEqual([])
    expect(canvasPages(canvas)).toHaveLength(1)
    await persist.settleWrites((id) => store.getFrame(id))
    expect(await db.$count(t.frames, eq(t.frames.canvasId, canvas.id))).toBe(0)
  },
)

it('starts no import from Storybook of which the task is refused, and leaves the canvas free for the next', async () => {
  held = []
  const picks = { url: 'https://shop.test/', components: ['Button'] }
  const starting = ask('POST', `/canvases/${canvas.id}/storybook/import`, picks)
  await vi.waitUntil(() => held!.length === 1)
  held[0]!(refused())
  expect(await starting).toMatchObject(NOT_SAVED)
  expect(runningJobOn(canvas.id)).toBeUndefined()
  expect(await db.$count(t.storybookSources, eq(t.storybookSources.canvasId, canvas.id))).toBe(0)
})

it('answers a card and a deletion as done, though what the request saw of the canvas before is refused', async () => {
  const refuseGuide = async (other: Promise<unknown>) => {
    held![0]!(refused())
    held = undefined
    expect(await other).toMatchObject(NOT_SAVED)
  }
  held = []
  const first = guide()
  await vi.waitUntil(() => held!.length === 1)
  const charge = vi.mocked(allowance.consumeResidentTask).getMockImplementation()!
  vi.mocked(allowance.consumeResidentTask).mockImplementationOnce(async (userId) => {
    await refuseGuide(first)
    return charge(userId)
  })
  expect((await ask('POST', `/canvases/${canvas.id}/cards`, { title: 'Welcome' })).status).toBe(200)
  expect(await db.$count(t.tasks, eq(t.tasks.canvasId, canvas.id))).toBe(1)

  held = []
  const second = guide()
  await vi.waitUntil(() => held!.length === 1)
  const deleted = transaction(async () => {
    restOn(canvas.id)
    await refuseGuide(second)
    return actions.deleteCanvas(canvas.id)
  })
  expect(await deleted).toBe(true)
  expect(await db.$count(t.canvases, eq(t.canvases.id, canvas.id))).toBe(0)
})

it('does not answer that a card is there already, having given its own task back, when that one is refused', async () => {
  const gate = () => {
    let open = () => {}
    const opened = new Promise<void>((resolve) => (open = resolve))
    return { open, opened }
  }
  /* neither sees the other's card before both are charged */
  const [charged, givesBack] = [gate(), gate()]
  const charge = vi.mocked(allowance.consumeResidentTask).getMockImplementation()!
  const refund = vi.mocked(allowance.refundResidentTask).getMockImplementation()!
  vi.mocked(allowance.consumeResidentTask)
    .mockImplementationOnce(async (userId) => {
      const task = await charge(userId)
      await charged.opened
      return task
    })
    .mockImplementationOnce((userId) => charge(userId).finally(charged.open))
  const refunds = vi.mocked(allowance.refundResidentTask).mockClear()
  refunds.mockImplementationOnce(async (...task) => {
    await givesBack.opened
    return refund(...task)
  })

  held = []
  const send = (requestId: string) => ask('POST', `/canvases/${canvas.id}/cards`, { title: 'Welcome', requestId })
  const answers = Promise.all([send('one'), send('two')])
  await vi.waitUntil(() => refunds.mock.calls.length === 1)
  expect(held).toHaveLength(1)
  held[0]!(refused())
  await onTheirWay(0)
  givesBack.open()
  expect(await answers).toMatchObject([NOT_SAVED, NOT_SAVED])
  expect(await db.$count(t.tasks, eq(t.tasks.canvasId, canvas.id))).toBe(0)
  await vi.waitUntil(async () => (await used()) === 0)
})

it('keeps a page copy of which the rest is refused, and stores that later', async () => {
  held = []
  const copying = ask('POST', `/canvases/${canvas.id}/pages/${home().id}/duplicate`, { pagesOnDemand: true })
  await vi.waitUntil(() => held!.length === 1)
  held[0]!(refused())
  expect(await copying).toMatchObject({ status: 200 })
  expect(canvasPages(canvas)).toHaveLength(2)
  await vi.waitUntil(() => held!.length === 2)
  held[1]!()
  await onTheirWay(0)
  const lines = await db.select().from(t.activity).where(eq(t.activity.canvasId, canvas.id))
  expect(lines).toMatchObject([{ message: expect.stringContaining('duplicated') }])
  const [row] = await db.select().from(t.canvases).where(eq(t.canvases.id, canvas.id))
  expect(row!.pages).toHaveLength(2)
})

it('does not have an older bundle copy a page again when the rest of its copy is refused', async () => {
  held = []
  const copying = ask('POST', `/canvases/${canvas.id}/pages/${home().id}/duplicate`)
  await vi.waitUntil(() => held!.length === 1)
  held[0]!(refused())
  /* its answer comes once the rest is stored */
  await vi.waitUntil(() => held!.length === 2)
  held[1]!()
  expect(await copying).toMatchObject({ status: 200, body: { page: canvasPages(canvas)[1], frames: [] } })
  expect(canvasPages(canvas)).toHaveLength(2)
})

it('tells of a page copy though its frames cannot be read for the answer', async () => {
  const from = home().id
  const loadPages = store.loadPages.bind(store)
  vi.spyOn(store, 'loadPages').mockImplementation(async (id, pages) => {
    if (!pages?.includes(from)) throw new Error('the database is shutting down')
    return loadPages(id, pages)
  })
  /* the page as a browser on an older bundle asks for it: with the HTML of every copy */
  const answer = await ask('POST', `/canvases/${canvas.id}/pages/${from}/duplicate`)
  vi.mocked(store.loadPages).mockRestore()
  expect(answer).toMatchObject({ status: 500, body: { error: expect.stringContaining('Could not duplicate') } })
  expect(canvasPages(canvas)).toHaveLength(2)
  const lines = await db.select().from(t.activity).where(eq(t.activity.canvasId, canvas.id))
  expect(lines).toMatchObject([{ message: expect.stringContaining('duplicated') }])
})

it('keeps a page copy whole when a rename made during it is refused', async () => {
  const [only] = canvasPages(canvas)
  const frame = actions.createFrame(canvas.id, { name: 'One', html: '<p>one</p>' }, actions.resolveActor({}))!
  await persist.settleWrites((id) => store.getFrame(id))

  /* the copy is being stored: whoever changes the pages now goes after it */
  const transaction = db.transaction.bind(db)
  let write = () => {}
  const written = new Promise<void>((resolve) => (write = resolve))
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
    await written
    return transaction(work)
  })
  const copying = ask('POST', `/canvases/${canvas.id}/pages/${only!.id}/duplicate`, { pagesOnDemand: true })
  await onTheirWay(1)
  held = []
  const pages = [{ id: only!.id, name: 'Renamed' }]
  const renaming = ask('PUT', `/canvases/${canvas.id}/pages`, { pages, expectedPages: canvasPages(canvas) })
  await onTheirWay(2)
  write()
  await vi.waitUntil(() => held!.length === 1)
  held[0]!(refused())
  held = undefined
  expect(await renaming).toMatchObject(NOT_SAVED)
  expect(await copying).toMatchObject({ status: 200 })

  const shown = () => {
    const now = store.getCanvas(canvas.id)!
    const on = (pageId: string) => now.frames.filter((one) => (one.pageId ?? only!.id) === pageId).length
    return canvasPages(now).map(({ id, name }) => [name, on(id)])
  }
  const whole = [
    [only!.name, 1],
    [expect.stringContaining('copy'), 1],
  ]
  expect(shown()).toEqual(whole)
  expect(store.getFrame(frame.id)!.name).toBe('One')
  await persist.settleWrites((id) => store.getFrame(id))
  expect(store.evictIdle(-1)).toBeGreaterThan(0)
  await store.load(canvas.id)
  expect(shown()).toEqual(whole)
})
