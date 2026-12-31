import { socketText } from '../server/lib/socketText.ts'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { Client, startServer, type Server } from './harness.ts'
import { until } from './support/until.ts'

/* The write boundary against the REAL server, its database included (see ./harness.ts): a
   request or tool call refused for its work budget part of the way leaves nothing in
   memory, tells the room nothing, and stores nothing, which the canvas's rows in the
   database, read before and after, prove. One that lands is stored whole, which a reboot on
   the same data directory proves. The harness runs every server with
   DOOP_WRITE_BOUNDARY=throw, so a store write outside any boundary fails the request. */

interface Seen {
  frames: { id: string; name: string; html: string }[]
  components: { name: string; rev: number }[]
  pages: { name: string }[]
  tokens: { name: string; value: string }[]
  guidelines: { name: string; markdown: string }[]
  comments: string[]
  activity: string[]
}

interface Doomed {
  id: string
  pages: { id: string }[]
}

let server: Server
let owner: Client
let key: string
let canvasId: string
let pageId: string

const doc = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

/* small enough to be read once, large enough that the main's write, which reads it several
   times over, runs out of a 1 MB budget after the definition and its frame exist */
const HEAVY = `<section class="big"><h2>Big</h2><p>${'lorem ipsum '.repeat(22_000)}</p></section>`

interface Joined {
  seen: Seen
  messages: { type: string; clientId?: string }[]
  clientId: string
  send(message: object): void
  close(): void
}

/** Everything the server holds for the canvas: what a person joining now is sent. */
function joined(): Promise<Joined> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${server.port}/ws`, { headers: { Cookie: owner.header() } })
    const clientId = `t-${Math.random()}`
    const messages: Joined['messages'] = []
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error('ws join timed out'))
    }, 8000)
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', canvasId, clientId, name: 'watcher', kind: 'user' })))
    ws.on('error', reject)
    ws.on('message', (data) => {
      const message = JSON.parse(socketText(data)) as {
        type: string
        clientId?: string
        canvas?: Partial<Pick<Seen, 'pages' | 'components' | 'tokens' | 'guidelines'>>
        comments?: { text: string }[]
        activity?: { message: string }[]
      }
      if (message.type !== 'init') return void messages.push(message)
      clearTimeout(timer)
      void owner
        .get(`/api/canvases/${canvasId}`)
        .then((res) => res.json())
        .then((canvas: { frames: Seen['frames'] }) =>
          resolve({
            seen: {
              frames: canvas.frames.map(({ id, name, html }) => ({ id, name, html })),
              components: (message.canvas?.components ?? []).map(({ name, rev }) => ({ name, rev })),
              pages: (message.canvas?.pages ?? []).map(({ name }) => ({ name })),
              tokens: (message.canvas?.tokens ?? []).map(({ name, value }) => ({ name, value })),
              guidelines: (message.canvas?.guidelines ?? []).map(({ name, markdown }) => ({ name, markdown })),
              comments: (message.comments ?? []).map((comment) => comment.text).sort(),
              /* lines of one millisecond come back from the database in either order */
              activity: (message.activity ?? []).map((item) => item.message).sort(),
            },
            messages,
            clientId,
            send: (sent) => ws.send(JSON.stringify(sent)),
            close: () => ws.close(),
          }),
        )
    })
  })
}

const seenNow = async () => {
  const view = await joined()
  view.close()
  return view.seen
}

/** What the room was told that changes a canvas (presence and the like aside). */
const writes = (messages: { type: string }[]) =>
  messages
    .map((message) => message.type)
    .filter((type) => /^(frame:|component|canvas:pages|activity|task|library|token|guideline|comment)/.test(type))

/** Resolves once `watching` has heard everything the room had to say before this call. A
   second socket sends a cursor, and the room relays it to `watching` after anything it sent
   there earlier: the room sends to one socket in order, and a request's broadcasts go out
   before its response. */
async function caughtUp(watching: Joined) {
  const other = await joined()
  try {
    other.send({ type: 'cursor', x: 1, y: 1 })
    await until(() => watching.messages.some((m) => m.type === 'cursor' && m.clientId === other.clientId), {
      what: 'the cursor relayed after the request',
    })
  } finally {
    other.close()
  }
}

/** Waits until the room has been told every one of `types`. */
const heardAll = (watching: Joined, types: string[]) =>
  until(() => types.every((type) => writes(watching.messages).includes(type)), {
    what: `the room told ${types.join(', ')}`,
  })

/** Every row the database holds for the canvas, every column, once the writes in flight have
 *  landed: what a reboot would load it from. A refused write leaves them as they were, which
 *  says what a reboot then a look would, and more (columns the room is never sent), without
 *  the restart. */
async function stored() {
  await server.settleWrites()
  const rows = (table: string, column: string) =>
    server.sql(`SELECT t.* FROM ${table} t WHERE t.${column} = '${canvasId}' ORDER BY t::text`)
  const all = {
    canvas: await rows('canvases', 'id'),
    frames: await rows('frames', 'canvas_id'),
    versions: await rows('frame_versions', 'canvas_id'),
    components: await rows('components', 'canvas_id'),
    revisions: await rows('component_revisions', 'canvas_id'),
    tokens: await rows('design_tokens', 'canvas_id'),
    guidelines: await rows('guidelines', 'canvas_id'),
    guidelineVersions: await rows('guideline_versions', 'canvas_id'),
    comments: await rows('comments', 'canvas_id'),
    tasks: await rows('tasks', 'canvas_id'),
    activity: await rows('activity', 'canvas_id'),
  }
  /* the canvas and its first page are there: an empty read would compare equal to anything */
  expect(all.canvas).toHaveLength(1)
  expect(all.frames.length).toBeGreaterThan(0)
  return all
}

async function reboot() {
  /* the debounced frame writes of what did land */
  await server.settleWrites()
  const dataDir = server.dataDir
  await server.stop({ keepData: true })
  server = await startServer({ DOOP_WORK_BUDGET_PARSE_MB: '1' }, dataDir)
}

async function mcpCall(name: string, args: Record<string, unknown>) {
  const res = await fetch(`${server.base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  expect(res.status).toBe(200)
  const body = (await res.json()) as { result: { isError?: boolean; content: { type: string; text?: string }[] } }
  return { isError: !!body.result.isError, text: body.result.content.map((block) => block.text ?? '').join('\n') }
}

beforeAll(async () => {
  server = await startServer({ DOOP_WORK_BUDGET_PARSE_MB: '1' })
  owner = await new Client(server).signUp('owner@boundary.test', 'Owner')
  key = ((await (await owner.post('/api/agent-keys', { name: 'agent' })).json()) as { secret: string }).secret
  const canvas = (await (await owner.post('/api/canvases', { name: 'Boundary' })).json()) as {
    id: string
    pages: { id: string }[]
  }
  canvasId = canvas.id
  pageId = canvas.pages[0]!.id
  const frame = await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Page', html: doc('<p>Hello</p>') })
  expect(frame.status).toBe(200)
}, 70_000)

afterAll(() => server?.stop())

describe('a request refused part of the way', () => {
  it('POST components: no definition, no Components page, no frame, no activity, in the room or the database', async () => {
    const before = await seenNow()
    const rows = await stored()
    const watching = await joined()
    const refused = await owner.post(`/api/canvases/${canvasId}/components`, { name: 'Big', html: HEAVY })
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as { code: string }).code).toBe('work_budget_exceeded')
    await caughtUp(watching)
    expect(writes(watching.messages)).toEqual([])
    watching.close()
    expect(await seenNow()).toEqual(before)
    expect(await stored()).toEqual(rows)
  }, 60_000)

  it('create_component over MCP: the same, and the tool says nothing was changed', async () => {
    const before = await seenNow()
    const rows = await stored()
    const watching = await joined()
    const refused = await mcpCall('create_component', { canvas_id: canvasId, name: 'Big', html: HEAVY })
    expect(refused.isError).toBe(true)
    expect(refused.text).toContain('Nothing was changed')
    await caughtUp(watching)
    expect(writes(watching.messages)).toEqual([])
    watching.close()
    expect(await seenNow()).toEqual(before)
    expect(await stored()).toEqual(rows)
  }, 60_000)
})

describe('a request that lands', () => {
  it('tells the room before it answers, and is stored whole', async () => {
    const watching = await joined()
    const made = await owner.post(`/api/canvases/${canvasId}/components`, {
      name: 'Chip',
      html: '<span class="chip">Chip</span>',
      css: '.chip { color: red }',
    })
    expect(made.status).toBe(200)
    /* committed as the response started: a client that has its answer has had the broadcasts */
    await heardAll(watching, ['component', 'frame:created', 'canvas:pages', 'activity'])
    const heard = writes(watching.messages)
    expect(heard).toContain('component')
    expect(heard).toContain('frame:created')
    expect(heard).toContain('canvas:pages')
    expect(heard).toContain('activity')
    /* in the order the request made them: the page before the frame placed on it */
    expect(heard.indexOf('canvas:pages')).toBeLessThan(heard.indexOf('frame:created'))
    watching.close()
    const after = await seenNow()
    expect(after.components).toEqual([{ name: 'Chip', rev: 1 }])
    expect(after.pages.map((page) => page.name)).toContain('Components')
    expect(after.frames.map((frame) => frame.name)).toContain('Chip')
    await reboot()
    expect(await seenNow()).toEqual(after)
  }, 60_000)

  it('an MCP tool call is committed when the tool returns', async () => {
    const watching = await joined()
    const made = await mcpCall('create_frame', {
      canvas_id: canvasId,
      name: 'From an agent',
      html: doc('<doop-use component="Chip"></doop-use>'),
      agent_name: 'Tester',
    })
    expect(made.isError).toBe(false)
    await heardAll(watching, ['frame:created'])
    watching.close()
    const after = await seenNow()
    expect(after.frames.map((frame) => frame.name)).toContain('From an agent')
    await reboot()
    expect((await seenNow()).frames.find((frame) => frame.name === 'From an agent')?.html).toContain('chip')
  }, 60_000)

  it('a refused PATCH of a main leaves the frame, its history, the component and the feed as they were', async () => {
    const before = await seenNow()
    const main = before.frames.find((frame) => frame.name === 'Chip')!
    const historyOf = async () => (await (await owner.get(`/api/frames/${main.id}/versions`)).json()) as unknown[]
    const history = await historyOf()
    const rows = await stored()
    const watching = await joined()
    const heavy = main.html
      .replace('>Chip<', '>Changed<')
      .replace('</body>', `<p>${'lorem ipsum '.repeat(40_000)}</p></body>`)
    const refused = await owner.patch(`/api/frames/${main.id}`, { html: heavy })
    expect(refused.status).toBe(422)
    await caughtUp(watching)
    expect(writes(watching.messages)).toEqual([])
    watching.close()
    expect(await historyOf()).toEqual(history)
    expect(await seenNow()).toEqual(before)
    expect(await stored()).toEqual(rows)
  }, 60_000)
})

describe('a canvas write that rejects', () => {
  /** Restart on the same database with this parse budget. */
  async function restartWithBudget(mb: string) {
    await server.settleWrites()
    const dataDir = server.dataDir
    await server.stop({ keepData: true })
    server = await startServer({ DOOP_WORK_BUDGET_PARSE_MB: mb }, dataDir)
  }

  it('a refused restore answers 422, and leaves the frame, its history and the room as they were', async () => {
    /* a design too heavy for the 1 MB budget to restore, written under a larger one, then
       replaced so that it is the version filed */
    await restartWithBudget('64')
    const heavyBody = `<doop-use component="Chip"></doop-use><p>${'lorem ipsum '.repeat(60_000)}</p>`
    const made = await owner.post(`/api/canvases/${canvasId}/frames`, { name: 'Heavy', html: doc(heavyBody) })
    expect(made.status).toBe(200)
    const frameId = ((await made.json()) as { id: string }).id
    expect((await owner.patch(`/api/frames/${frameId}`, { html: doc('<p>Light</p>') })).status).toBe(200)
    await restartWithBudget('1')

    const historyOf = async () =>
      (await (await owner.get(`/api/frames/${frameId}/versions`)).json()) as { id: string; htmlBytes: number }[]
    const history = await historyOf()
    const heavy = history.find((version) => version.htmlBytes > 400_000)
    expect(heavy).toBeDefined()
    const before = await seenNow()
    const rows = await stored()
    const watching = await joined()
    const refused = await owner.post(`/api/frames/${frameId}/versions/${heavy!.id}/restore`, {})
    expect(refused.status).toBe(422)
    expect(((await refused.json()) as { code: string }).code).toBe('work_budget_exceeded')
    await caughtUp(watching)
    expect(writes(watching.messages)).toEqual([])
    watching.close()
    expect(await historyOf()).toEqual(history)
    expect(await seenNow()).toEqual(before)
    expect(await stored()).toEqual(rows)
  }, 120_000)

  it('set_frame_html over MCP refused for its budget changes nothing, and the room hears nothing', async () => {
    const before = await seenNow()
    const rows = await stored()
    const main = before.frames.find((frame) => frame.name === 'Chip')!
    const watching = await joined()
    const refused = await mcpCall('set_frame_html', {
      frame_id: main.id,
      html: main.html.replace('</body>', `<p>${'lorem ipsum '.repeat(40_000)}</p></body>`),
      agent_name: 'Tester',
    })
    expect(refused.isError).toBe(true)
    await caughtUp(watching)
    expect(writes(watching.messages)).toEqual([])
    watching.close()
    expect(await seenNow()).toEqual(before)
    expect(await stored()).toEqual(rows)
  }, 60_000)
})

describe('a change Postgres does not take', () => {
  /* one row of several is refused, the line of activity: none of the others may land without it. A comment is stored
     before its line, so there it is the comment itself */
  beforeAll(async () => {
    await server.sql(
      `CREATE FUNCTION refuse_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused''; END'`,
    )
    await server.sql(
      `CREATE TRIGGER refuse_row BEFORE INSERT ON activity FOR EACH ROW WHEN (NEW.message LIKE '%unstorable%') EXECUTE FUNCTION refuse_row()`,
    )
    await server.sql(
      `CREATE TRIGGER refuse_comment BEFORE INSERT ON comments FOR EACH ROW WHEN (NEW.text = 'unstorable') EXECUTE FUNCTION refuse_row()`,
    )
  })
  afterAll(() => server.sql('DROP FUNCTION refuse_row CASCADE'))

  /** `ask` for a change: afterwards all is as it was, for whoever looks, in the database and in the room. */
  async function changesNothing(ask: () => Promise<void>) {
    const before = await seenNow()
    const rows = await stored()
    const watching = await joined()
    await ask()
    await caughtUp(watching)
    expect(writes(watching.messages)).toEqual([])
    watching.close()
    expect(await seenNow()).toEqual(before)
    expect(await stored()).toEqual(rows)
  }

  const requests: [what: string, ask: () => Promise<Response>][] = [
    ['a comment', () => owner.post(`/api/canvases/${canvasId}/comments`, { pageId, x: 1, y: 2, text: 'unstorable' })],
    [
      'a new frame',
      () => owner.post(`/api/canvases/${canvasId}/frames`, { name: 'unstorable', html: doc('<p>New</p>') }),
    ],
    [
      'a renamed frame',
      async () => owner.patch(`/api/frames/${(await seenNow()).frames[0]!.id}`, { name: 'unstorable' }),
    ],
    [
      'a token',
      () => owner.post(`/api/canvases/${canvasId}/tokens`, { name: '--unstorable', type: 'color', value: '#111111' }),
    ],
    [
      'a style guide',
      () => owner.put(`/api/canvases/${canvasId}/guidelines/voice`, { title: 'unstorable', markdown: 'Be brief' }),
    ],
  ]

  it.each(requests)('%s over REST: answered 503, to be sent again, and nothing has changed', async (what, ask) => {
    await changesNothing(async () => {
      const refused = await ask()
      expect(refused.status).toBe(503)
      /* the editor sends no comment again by itself: one that was stored after all would be there twice */
      expect(refused.headers.get('retry-after')).toBe(what === 'a comment' ? null : '1')
      expect(await refused.json()).toEqual({ error: "Couldn't save that change. Try again.", code: 'not_saved' })
    })
  })

  it('a tool call over MCP: the tool says so, and nothing has changed', async () => {
    await changesNothing(async () => {
      const refused = await mcpCall('create_frame', {
        canvas_id: canvasId,
        name: 'unstorable',
        html: doc('<p>New</p>'),
        agent_name: 'Tester',
      })
      expect(refused.isError).toBe(true)
      expect(refused.text).toBe("Couldn't save that change. Try again.")
    })
  })

  it('a component brought up to date with its source: answered 503, and it stays as it was', async () => {
    const source = ((await (await owner.post('/api/canvases', { name: 'Source' })).json()) as { id: string }).id
    const button = (look: string) => ({ name: 'Held', html: `<button class="b">${look}</button>` })
    const made = await owner.post(`/api/canvases/${source}/components`, button('First look'))
    const { id } = ((await made.json()) as { component: { id: string } }).component
    const imported = { sourceCanvasId: source, component: id }
    expect((await owner.post(`/api/canvases/${canvasId}/components/import`, imported)).status).toBe(200)
    expect((await owner.patch(`/api/canvases/${source}/components/${id}`, button('Second look'))).status).toBe(200)
    await server.sql(
      `CREATE TRIGGER refuse_held BEFORE INSERT ON activity FOR EACH ROW WHEN (NEW.message LIKE '%Held%') EXECUTE FUNCTION refuse_row()`,
    )
    for (const ask of [
      () => owner.post(`/api/canvases/${canvasId}/components/${id}/sync`, {}),
      () => owner.post(`/api/canvases/${canvasId}/components/import`, imported),
    ])
      await changesNothing(async () => {
        const refused = await ask()
        expect(await refused.json()).toMatchObject({ code: 'not_saved' })
        expect(refused.status).toBe(503)
      })
  })

  it('leaves the canvas open for the next change', async () => {
    const made = await owner.post(`/api/canvases/${canvasId}/comments`, { pageId, x: 1, y: 2, text: 'storable' })
    expect(made.status).toBe(200)
    expect((await seenNow()).comments).toContain('storable')
  })
})

describe('text that Postgres cannot hold', () => {
  it('is stored without it, wherever it comes in', async () => {
    const [bad, held] = ['caf\0é', 'café']
    const at = `/api/canvases/${canvasId}`
    for (const answer of [
      await owner.post(`${at}/comments`, { pageId, x: 1, y: 2, text: bad }),
      await owner.put(`${at}/guidelines/tone`, { title: bad, markdown: bad }),
      await owner.patch(at, { name: bad }),
    ])
      expect(answer.status).toBe(200)
    const status = await mcpCall('set_status', { canvas_id: canvasId, agent_name: 'Tester', status: bad })
    expect(status.isError).toBe(false)
    const { canvas, comments, guidelines, tasks } = await stored()
    expect(canvas).toMatchObject([{ name: held }])
    expect(comments.map(({ text }) => text)).toContain(held)
    expect(guidelines).toContainEqual(expect.objectContaining({ name: 'tone', title: held, markdown: held }))
    expect(tasks.map(({ status }) => status)).toContain(held)
  })
})

describe('a canvas deleted while it is worked on', () => {
  it('stays deleted, with nothing left of it', async () => {
    const made = (await (await owner.post('/api/canvases', { name: 'Doomed' })).json()) as Doomed
    const at = `/api/canvases/${made.id}`
    const frame = (await (
      await owner.post(`${at}/frames`, { name: 'Page', html: doc('<p>Hello</p>') })
    ).json()) as Doomed
    const pageId = made.pages[0]!.id
    const work = [
      (n: number) => owner.patch(at, { name: `Doomed ${n}` }),
      (n: number) => owner.patch(`/api/frames/${frame.id}`, { html: doc(`<p>Hello ${n}</p>`) }),
      (n: number) => owner.post(`${at}/comments`, { pageId, x: 1, y: 2, text: `note ${n}` }),
      () => owner.get(at),
    ]
    let over = false
    const statuses = work.map((): number[] => [])
    const working = work.map(async (ask, which) => {
      for (let n = 0; !over; n++) statuses[which]!.push((await ask(n)).status)
    })
    const eachAnswered = (times: number) => statuses.every((answers) => answers.length >= times)
    await until(() => eachAnswered(2), { what: 'work on the canvas' })
    expect((await owner.delete(at)).status).toBe(200)
    const before = Math.max(...statuses.map((answers) => answers.length))
    await until(() => eachAnswered(before + 3), { what: 'more work on it afterwards' })
    over = true
    await Promise.all(working)
    expect(statuses.map((answers) => [answers[0], answers.at(-1)])).toEqual(work.map(() => [200, 404]))
    expect((await owner.get(at)).status).toBe(404)

    await server.settleWrites()
    const tables = await server.sql(
      `SELECT table_name FROM information_schema.columns WHERE column_name = 'canvas_id' AND table_schema = 'public'`,
    )
    expect(tables.length).toBeGreaterThan(10)
    for (const { table_name: table } of tables)
      expect([table, await server.sql(`SELECT 1 FROM ${String(table)} WHERE canvas_id = '${made.id}'`)]).toEqual([
        table,
        [],
      ])
    expect(await server.sql(`SELECT 1 FROM canvases WHERE id = '${made.id}'`)).toEqual([])
  }, 60_000)
})

describe('a change that was answered', () => {
  it('is in the database by then: a server killed right after has it at its next start', async () => {
    expect(
      (await owner.post(`/api/canvases/${canvasId}/comments`, { pageId, x: 1, y: 2, text: 'last words' })).status,
    ).toBe(200)
    const guide = { title: 'Voice', markdown: 'Be brief' }
    expect((await owner.put(`/api/canvases/${canvasId}/guidelines/voice`, guide)).status).toBe(200)
    const ink = { name: '--ink', type: 'color', value: '#123456' }
    expect((await mcpCall('create_tokens', { canvas_id: canvasId, tokens: [ink], agent_name: 'Tester' })).isError).toBe(
      false,
    )
    const { comments, guidelines, tokens, activity } = await seenNow()
    expect(comments).toContain('last words')
    expect(guidelines).toContainEqual({ name: 'voice', markdown: 'Be brief' })
    expect(tokens).toContainEqual({ name: '--ink', value: '#123456' })
    const { dataDir } = server
    await server.kill()
    server = await startServer({ DOOP_WORK_BUDGET_PARSE_MB: '1' }, dataDir)
    expect(await seenNow()).toMatchObject({ comments, guidelines, tokens, activity })
  }, 60_000)

  it('has two quick changes of one row in the order the room heard them', async () => {
    /* the first takes longer to store */
    await server.sql(
      `CREATE FUNCTION slow_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.5); RETURN NEW; END'`,
    )
    await server.sql(
      `CREATE TRIGGER slow_row BEFORE UPDATE ON design_tokens FOR EACH ROW WHEN (NEW.value = '#000001') EXECUTE FUNCTION slow_row()`,
    )
    const watching = await joined()
    const change = (value: string) => owner.put(`/api/canvases/${canvasId}/tokens/--ink`, { type: 'color', value })
    const answers = await Promise.all(['#000001', '#000002', '#000003'].map(change))
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200])
    const heard = watching.messages.filter((message) => message.type === 'tokens') as unknown as Seen[]
    watching.close()
    expect(heard).toHaveLength(3)
    const last = heard.at(-1)!.tokens.find((token) => token.name === '--ink')!.value
    const [row] = await server.sql(`SELECT value FROM design_tokens WHERE canvas_id = '${canvasId}' AND name = '--ink'`)
    expect(row!.value).toBe(last)
    expect((await seenNow()).tokens).toContainEqual({ name: '--ink', value: last })
    await server.sql('DROP FUNCTION slow_row CASCADE')
  })
})
