import { expectText } from './support/expectText.ts'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Piscina } from 'piscina'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Actor, Frame } from '../shared/types.ts'
import type { Conn } from '../server/realtime/rooms.ts'
import { changeOnItsWay } from './support/refusedChange.ts'

/* access reads from the server's memory: there is no database here */
vi.mock('../server/workspaces/accessReads.ts', () => import('./memoryAccess.ts'))
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { buildMcpServer } = await import('../server/agents/mcp.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')
const { findTypistsThrough } = await import('../server/canvas/frames/frameInUse.ts')
const { joinConnection, leaveConnection, typistIn } = await import('../server/realtime/rooms.ts')
const { detached, keep, transaction } = await import('../server/db/writes/journal.ts')

/* An agent's rewrite of a whole frame (server/canvas/frames/frameRewrite.ts): it lands on the design the agent has read, and on
   nothing else. */

const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const doc = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`
const LAUNCH = doc('<h1>Launch</h1><p>From $10</p>')

let canvasId: string
beforeEach(() => {
  actions.wire(
    () => {},
    () => {},
  )
  findTypistsThrough(typistIn)
  canvasId = store.createCanvas('rewrites', 'owner').id
})
afterEach(() => vi.restoreAllMocks())

const adasFrame = (html = LAUNCH) => actions.createFrame(canvasId, { name: 'Hero', html }, ada)!
const change = (frame: Frame, from: string, to: string, actor = ada) =>
  actions.updateFrame(frame.id, { html: frame.html.replace(from, to) }, actor)

/** Somebody has a text of the frame open, and their browser said so last at this time. */
function typing(frame: Frame, at = Date.now()) {
  const conn = { ws: {}, canvasId, presence: { name: 'Ada' }, typing: { frameId: frame.id, at } } as Conn
  joinConnection(conn)
  return () => leaveConnection(conn.ws)
}

describe('over MCP', () => {
  let client: Client
  beforeEach(async () => {
    const server = buildMcpServer('Owner', 'owner')
    client = new Client({ name: 'rewrite-test', version: '1.0.0' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await server.connect(b)
    await client.connect(a)
  })
  afterEach(() => client.close())

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: { agent_name: 'Claude', ...args } })) as {
      isError?: boolean
      content: { type: string; text?: string }[]
    }
    return { refused: !!result.isError, text: result.content.map((part) => part.text ?? '').join('\n') }
  }
  const read = async (frame: Frame, agent_name = 'Claude') => {
    const { text } = await call('get_frame', { frame_id: frame.id, agent_name })
    return JSON.parse(text.slice(0, text.lastIndexOf('}') + 1)) as { html: string; version: string }
  }
  const rewrite = (frame: Frame, version?: string, more: Record<string, unknown> = {}) =>
    call('set_frame_html', { frame_id: frame.id, html: doc('<h1>Redesigned</h1>'), version, ...more })

  it('pages through the same HTML and version as a full read, without the frame summary', async () => {
    const frame = adasFrame(doc('<p>Some text</p>'.repeat(2500)))
    const frame_id = frame.id
    const { html, version } = await read(frame)
    const page = async (offset: number, limit: number) => {
      const { text } = await call('get_frame', { frame_id, offset, limit })
      return JSON.parse(text) as { html: string; next_offset: number | null }
    }
    expect(await page(0, 100_000)).toEqual({
      version,
      total_chars: html.length,
      offset: 0,
      html: html.slice(0, 30_000),
      next_offset: 30_000,
    })
    expect(await page(30_000, 32)).toMatchObject({ html: html.slice(30_000, 30_032), next_offset: 30_032 })
    expect(await page(html.length + 1, 200)).toMatchObject({ offset: html.length, html: '', next_offset: null })
  })

  it('finds literal text with original offsets and pages through matches within a single HTML budget', async () => {
    const frame = adasFrame(doc('İstanbul' + '<p>Sale [2+1]</p>'.repeat(7)))
    const frame_id = frame.id
    const { html, version } = await read(frame)
    const query = 'sale [2+1]'
    const search = async (offset: number, limit: number) => {
      const { text } = await call('get_frame', { frame_id, query, offset, limit })
      return JSON.parse(text) as {
        matches: { index: number; offset: number; html: string }[]
        next_offset: number | null
      }
    }
    const hits = [...html.matchAll(/Sale/g)].map((hit) => hit.index)
    const first = await search(0, 80)
    expect(first).toMatchObject({ version, total_chars: html.length, next_offset: hits[5] })
    expect(first.matches.map((m) => m.index)).toEqual(hits.slice(0, 5))
    expect(first.matches.map((m) => m.html).join('')).toHaveLength(80)
    for (const match of first.matches) {
      expect(match.html).toBe(html.slice(match.offset, match.offset + 16))
      expect(match.html).toContain('Sale [2+1]')
    }
    expect(await search(first.next_offset!, query.length)).toMatchObject({
      matches: [{ html: 'Sale [2+1]', index: hits[5] }],
      next_offset: hits[6],
    })
    expect(await search(hits[6]!, 100)).toMatchObject({ matches: [{ index: hits[6] }], next_offset: null })
    expect(await search(html.length, 100)).toEqual({
      version,
      total_chars: html.length,
      matches: [],
      next_offset: null,
    })
    for (const options of [{ limit: 1 }, { inspect_instances: {} }, { offset: -1 }, { query: '  ' }]) {
      expect((await call('get_frame', { frame_id, query, ...options })).refused).toBe(true)
    }
  })

  it('replaces a design with the version it was read at', async () => {
    const frame = adasFrame()
    const { version, html } = await read(frame)
    expect(html).toBe(LAUNCH)
    expect((await rewrite(frame, version)).refused).toBe(false)
    expect(frame.html).toContain('Redesigned')
  })

  it('refuses one that others worked on without a version, or with one it never had, and writes nothing', async () => {
    const frame = adasFrame()
    for (const version of [undefined, 'latest', String(frame.updatedAt + 1000)]) {
      const refusal = await rewrite(frame, version)
      expect(refusal.refused).toBe(true)
      expect(refusal.text).toContain('(last Ada)')
      expect(refusal.text).toContain('get_frame')
    }
    expect(frame.html).toBe(LAUNCH)
  })

  it('says what somebody changed since, and takes the rewrite with the version that has it', async () => {
    const frame = adasFrame()
    const { version } = await read(frame)
    change(frame, 'Launch', 'Summer sale')

    const refusal = await rewrite(frame, version)
    expect(refusal.refused).toBe(true)
    expect(refusal.text).toContain('this frame was changed by Ada after the version you read')
    expect(refusal.text).toContain('It had: <h1>Launch</h1>')
    expect(refusal.text).toContain('It now has: <h1>Summer sale</h1>')
    expect(frame.html).toContain('Summer sale')

    const named = /with version "(\d+)"/.exec(refusal.text)?.[1]
    expect((await rewrite(frame, named, { html: doc('<h2>Summer sale</h2>') })).refused).toBe(false)
    expect(frame.html).toContain('<h2>Summer sale</h2>')
  })

  it('has a frame read again where the change is too long to quote', async () => {
    const frame = adasFrame()
    const { version } = await read(frame)
    change(frame, 'Launch', 'Sale '.repeat(400))
    const { text } = await rewrite(frame, version)
    expect(text).toContain('Read the frame with get_frame')
    expect(text).not.toContain('It now has')
  })

  it('counts neither a move, a rename nor a sign-off as a change of the design', async () => {
    const frame = adasFrame()
    const { version } = await read(frame)
    actions.updateFrame(frame.id, { x: 400 }, ada)
    actions.updateFrame(frame.id, { name: 'Landing' }, ada)
    expect(String(frame.updatedAt)).not.toBe(version)
    expect((await rewrite(frame, version)).refused).toBe(false)
  })

  it('counts the id an element got from a comment, which a rewrite has to keep', async () => {
    const frame = adasFrame()
    const { version } = await read(frame)
    const { id } = (await actions.ensureElementId(frame.id, 'body > h1', 'Ada'))!
    const refusal = await rewrite(frame, version)
    expect(refusal.refused).toBe(true)
    expect(refusal.text).toContain(`It now has: <h1 data-doop-id="${id}">`)
  })

  it('does not count a document a browser wrote out its own way', async () => {
    const frame = adasFrame(doc("<p class='lead'>From $10<br/></p>"))
    const { version } = await read(frame)
    change(frame, "<p class='lead'>From $10<br/></p>", '<p class="lead">From $10<br></p>')
    expect((await rewrite(frame, version)).refused).toBe(false)
  })

  it('lets an agent rework what it alone has made and changed, with no version', async () => {
    const { text } = await call('create_frame', { canvas_id: canvasId, name: 'Own', html: LAUNCH })
    expect(text).toContain('"version"')
    const frame = store.getCanvas(canvasId)!.frames.at(-1)!
    await call('edit_frame_html', { frame_id: frame.id, old_str: 'Launch', new_str: 'Sale' })
    expect((await rewrite(frame)).refused).toBe(false)

    change(frame, 'Redesigned', 'Reworded')
    expect((await rewrite(frame)).refused).toBe(true)
    expect(frame.html).toContain('Reworded')
  })

  it('refuses a version that lacks another agent’s edit', async () => {
    const frame = adasFrame()
    const { version } = await read(frame)
    await call('edit_frame_html', { frame_id: frame.id, old_str: '$10', new_str: '$20', agent_name: 'Codex' })
    const refusal = await rewrite(frame, version)
    expect(refusal.refused).toBe(true)
    expect(refusal.text).toContain('this frame was changed by Codex')
  })

  /* two sessions of one agent look the same from here */
  it.each([
    [
      'an edit',
      (frame: Frame) => call('edit_frame_html', { frame_id: frame.id, old_str: '$10', new_str: '$20' }),
      '<p>From $20</p>',
    ],
    ['a rewrite', async (frame: Frame) => rewrite(frame, (await read(frame)).version), '<h1>Redesigned</h1>'],
  ])('refuses a version that lacks %s made under the agent’s own name', async (_what, write, now) => {
    const frame = adasFrame()
    const { version } = await read(frame)
    expect((await write(frame)).refused).toBe(false)
    const refusal = await rewrite(frame, version, { html: doc('<h1>Older</h1>') })
    expect(refusal.refused).toBe(true)
    expect(refusal.text).toContain('changed under your own name after the version you read')
    expect(frame.html).toContain(now)
    const named = /with version "(\d+)"/.exec(refusal.text)?.[1] ?? (await read(frame)).version
    expect((await rewrite(frame, named, { html: doc('<h1>Older</h1>') })).refused).toBe(false)
  })

  it('needs no version for a design the agent has replaced whole, until somebody else works on it', async () => {
    const frame = adasFrame()
    const { version } = await read(frame)
    expect((await rewrite(frame, version)).refused).toBe(false)
    await call('edit_frame_html', { frame_id: frame.id, old_str: 'Redesigned', new_str: 'Reworded' })
    expect((await rewrite(frame)).refused).toBe(false)
    change(frame, 'Redesigned', 'Reworded by Ada')
    expect((await rewrite(frame)).refused).toBe(true)
  })

  it('does not take an agent’s own edit for having read the rest', async () => {
    const frame = adasFrame()
    await call('edit_frame_html', { frame_id: frame.id, old_str: '$10', new_str: '$20' })
    expect((await rewrite(frame)).refused).toBe(true)
  })

  it('writes into an empty frame without a version', async () => {
    const frame = adasFrame('')
    expect((await rewrite(frame)).refused).toBe(false)
  })

  describe('streamed', () => {
    const chunk = (frame: Frame, html_chunk: string, more: Record<string, unknown> = {}) =>
      call('append_frame_html', { frame_id: frame.id, html_chunk, ...more })

    it('is refused at its first chunk, before the frame is cleared', async () => {
      const frame = adasFrame()
      const { version } = await read(frame)
      change(frame, 'Launch', 'Summer sale')
      expect((await chunk(frame, '<html><body><h1>', { start: true })).refused).toBe(true)
      expect((await chunk(frame, '<html><body><h1>', { start: true, version })).refused).toBe(true)
      expect(frame.html).toContain('Summer sale')
      expect(actions.isFrameMidStream(frame.id)).toBe(false)
    })

    it('is taken at the version that was read, and started over at the same one', async () => {
      const frame = adasFrame()
      const { version } = await read(frame)
      expect((await chunk(frame, '<html><body><h1>Nwe', { start: true, version })).refused).toBe(false)
      /* what the open stream has written since is nothing new to the agent */
      expect((await chunk(frame, '<html><body><h1>New', { start: true, version })).refused).toBe(false)
      const finished = await chunk(frame, '</h1></body></html>', { done: true })
      expect(frame.html).toContain('<h1>New</h1>')
      expect((await chunk(frame, '<html><body>', { start: true, version })).refused).toBe(true)
      expect(frame.html).toContain('<h1>New</h1>')
      const { version: written } = JSON.parse(finished.text.slice(0, finished.text.lastIndexOf('}') + 1))
      expect(written).toBe(String(frame.updatedAt))
      expect((await chunk(frame, '<html><body>', { start: true, version: written })).refused).toBe(false)
    })

    it('gives no version for a design somebody else has worked on meanwhile', async () => {
      const frame = adasFrame('')
      await chunk(frame, '<html><body><h1>New</h1>', { start: true })
      change(frame, 'New', 'Newer')
      const finished = await chunk(frame, '</body></html>', { done: true })
      expect(finished.refused).toBe(false)
      expect(finished.text).not.toContain('"version"')
    })
  })

  describe('of a large frame, prepared on the worker', () => {
    const LARGE = doc(`<h1>Launch</h1>${'<p>Text</p>'.repeat(4000)}`)
    /** Something else happens while the next save is on the worker. */
    const meanwhile = (happens: () => void) => {
      const run = Piscina.prototype.run
      vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(async function (this: Piscina, ...args) {
        const reply: unknown = await run.apply(this, args)
        /* somebody else's: not part of the tool call that waits here, nor undone with it */
        detached(happens)
        return reply
      })
    }

    const REDESIGNED = LARGE.replace('Launch', 'Redesigned')
    describe.each([
      ['a document', (frame: Frame, version: string) => rewrite(frame, version, { html: REDESIGNED })],
      [
        'a first chunk',
        (frame: Frame, version: string) =>
          call('append_frame_html', { frame_id: frame.id, html_chunk: REDESIGNED, start: true, version }),
      ],
    ])('%s', (_what, write) => {
      it('leaves the change that landed meanwhile', async () => {
        const frame = adasFrame(LARGE)
        const { version } = await read(frame)
        meanwhile(() => change(frame, 'Launch', 'Summer sale'))
        const refusal = await write(frame, version)
        expect(refusal.refused).toBe(true)
        expect(refusal.text).toContain('this frame was changed by Ada')
        expect(frame.html.slice(0, 100)).toContain('Summer sale')
      })

      it('gives way to somebody who has opened a text meanwhile, which changes nothing in the frame', async () => {
        const frame = adasFrame(LARGE)
        const { version } = await read(frame)
        let stop = () => {}
        meanwhile(() => (stop = typing(frame)))
        const refusal = await write(frame, version)
        stop()
        expect(refusal).toMatchObject({ refused: true, text: expect.stringContaining('Ada is typing in this frame') })
        expect(frame.html).toBe(LARGE)
        expect(actions.isFrameMidStream(frame.id)).toBe(false)
        expect((await write(frame, version)).refused).toBe(false)
      })
    })

    it('goes on past a move that landed meanwhile', async () => {
      const frame = adasFrame(LARGE)
      const { version } = await read(frame)
      meanwhile(() => actions.updateFrame(frame.id, { x: 400 }, ada))
      expect((await rewrite(frame, version, { html: REDESIGNED })).refused).toBe(false)
      expect(frame).toMatchObject({ x: 400, html: expect.stringContaining('Redesigned') })
    })
  })

  /* somebody else's change that Postgres did not take: memory showed it until then */
  describe('after a change that was undone', () => {
    const bob: Actor = { name: 'Bob', kind: 'user', color: '#0a7' }
    const moved = (frame: Frame, x: number) => actions.updateFrame(frame.id, { x }, bob)
    /** Does something that is not undone with what is under it. */
    const stored = (work: () => unknown) =>
      transaction(async () => {
        keep()
        work()
      })

    it('still needs no version for what the agent alone has made', async () => {
      await call('create_frame', { canvas_id: canvasId, name: 'Own', html: LAUNCH })
      const frame = store.getCanvas(canvasId)!.frames.at(-1)!
      const other = changeOnItsWay(canvasId, () => change(frame, 'Launch', 'Summer sale'))
      await other.refuse()
      expect(frame.html).toBe(LAUNCH)
      moved(frame, 400)
      expect((await rewrite(frame)).refused).toBe(false)
    })

    it.each([
      ['a design that was undone', async () => {}],
      ['one that somebody has moved, which stays', (frame: Frame) => stored(() => moved(frame, 200))],
    ])('refuses the version of %s, also once the frame is past it', async (_what, onTop) => {
      const frame = adasFrame()
      const other = changeOnItsWay(canvasId, () => change(frame, 'Launch', 'Summer sale'))
      const over = onTop(frame)
      const { version, html } = await read(frame)
      expect(html).toContain('Summer sale')
      await other.refuse()
      await over
      expect((await rewrite(frame, version)).refused).toBe(true)
      moved(frame, 400)
      expect(Number(version)).toBeLessThan(frame.updatedAt)
      const refusal = await rewrite(frame, version)
      expect(refusal.refused).toBe(true)
      expect(refusal.text).toContain('It now has: <h1>Launch</h1>')
      expect(frame.html).toBe(LAUNCH)
      expect((await rewrite(frame, (await read(frame)).version)).refused).toBe(false)
    })

    it('takes a design read at a move that was undone', async () => {
      const frame = adasFrame()
      const other = changeOnItsWay(canvasId, () => moved(frame, 400))
      const { version } = await read(frame)
      await other.refuse()
      expect(Number(version)).toBeGreaterThan(frame.updatedAt)
      expect((await rewrite(frame, version)).refused).toBe(false)
    })

    it('never takes its version for that of the change that somebody makes next', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now())
      const frame = adasFrame()
      const other = changeOnItsWay(canvasId, () => change(frame, 'Launch', 'Summer sale'))
      const { version } = await read(frame)
      await other.refuse()
      change(frame, 'From $10', 'From $20', bob)
      const refusal = await rewrite(frame, version)
      expect(refusal.refused).toBe(true)
      expect(frame.html).toContain('From $20')
    })

    it('counts what somebody has stored on top of it as theirs', async () => {
      const frame = adasFrame()
      const { version } = await read(frame)
      const other = changeOnItsWay(canvasId, () => actions.updateFrame(frame.id, { name: 'Landing' }, ada))
      const written = stored(() => change(frame, 'Launch', 'Summer sale', bob))
      await other.refuse()
      await written
      expect(frame).toMatchObject({ name: 'Hero', html: expect.stringContaining('Summer sale') })
      const refusal = await rewrite(frame, version)
      expect(refusal.text).toContain('this frame was changed by Bob')
      expect((await rewrite(frame, (await read(frame)).version)).refused).toBe(false)
    })
  })

  describe('while somebody is typing in the frame', () => {
    it('is refused until they are done, and small edits are not', async () => {
      const frame = adasFrame()
      const { version } = await read(frame)
      const stop = typing(frame)
      const refusal = await rewrite(frame, version)
      expect(refusal).toMatchObject({ refused: true, text: expect.stringContaining('Ada is typing in this frame') })
      expect((await call('edit_frame_html', { frame_id: frame.id, old_str: '$10', new_str: '$20' })).refused).toBe(
        false,
      )
      expect((await rewrite(adasFrame(''))).refused).toBe(false)
      stop()
      expect((await rewrite(frame, (await read(frame)).version)).refused).toBe(false)
    })

    it('shows an edit of most of the frame at once, which is played back otherwise', async () => {
      const most = { old_str: '<h1>Launch</h1><p>From $10</p>', new_str: `<h2>${'Redesigned '.repeat(20)}</h2>` }
      const [open, closed] = [adasFrame(), adasFrame()]
      const stop = typing(open)
      for (const frame of [open, closed])
        expect((await call('edit_frame_html', { frame_id: frame.id, ...most })).refused).toBe(false)
      expect([open, closed].map(({ id }) => actions.isFrameStreaming(id))).toEqual([false, true])
      stop()
    })

    it('does not wait for a text field left open', async () => {
      const frame = adasFrame()
      const { version } = await read(frame)
      const stop = typing(frame, Date.now() - 61_000)
      expect((await rewrite(frame, version)).refused).toBe(false)
      stop()
    })
  })
})

describe('by the Doop Agent', () => {
  const doop = actions.resolveActor({ name: 'Doop', kind: 'agent' })
  const LONG = doc(`<h1>Redesigned</h1><p>${'Longer copy. '.repeat(8)}</p>`)
  function agent() {
    const state = newRunState()
    return {
      state,
      async run(name: string, input: Record<string, unknown>) {
        const result = await execTool({ type: 'tool_use', id: 't1', name, input }, canvasId, doop, state)
        return { refused: !!result.is_error, text: expectText(result.content) }
      },
    }
  }
  const versionIn = (text: string) => /Version: (\d+)/.exec(text)?.[1]

  it('uses the same bounded search and continuation as MCP', async () => {
    const frame = adasFrame(doc('<h1>Launch</h1><h2>Launch</h2>'))
    const { run } = agent()
    const frame_id = frame.id
    const first = await run('get_frame_html', { frame_id, query: 'launch', limit: 6 })
    const second = frame.html.lastIndexOf('Launch')
    expect(first.text).toContain(`offset=${second}`)
    expect(first.text.endsWith('\nLaunch')).toBe(true)
    const next = await run('get_frame_html', { frame_id, query: 'launch', offset: second, limit: 6 })
    expect(next.text).toContain(`match 1 at ${second}`)
    expect(next.text).not.toContain('Repeat the query')
  })

  it('replaces a design with the version it was read at, in every part of a long read', async () => {
    const frame = adasFrame(doc(`<h1>Launch</h1>${'<p>Text</p>'.repeat(300)}`))
    const { run } = agent()
    const first = await run('get_frame_html', { frame_id: frame.id, limit: 1000 })
    const second = await run('get_frame_html', { frame_id: frame.id, offset: 1000, limit: 1000 })
    const found = await run('get_frame_html', { frame_id: frame.id, query: 'Launch' })
    const version = versionIn(first.text)
    expect(version).toBe(String(frame.updatedAt))
    expect([versionIn(second.text), versionIn(found.text)]).toEqual([version, version])

    expect((await run('set_frame_html', { frame_id: frame.id, html: LONG })).refused).toBe(true)
    expect(frame.html).toContain('Launch')
    expect((await run('set_frame_html', { frame_id: frame.id, html: LONG, version })).refused).toBe(false)
    expect(frame.html).toContain('Redesigned')
  })

  it('keeps the draft of a rewrite that is refused, to commit again', async () => {
    const frame = adasFrame()
    const { run, state } = agent()
    const version = versionIn((await run('get_frame_html', { frame_id: frame.id })).text)
    await run('begin_frame_rewrite', { frame_id: frame.id })
    await run('append_frame_rewrite', { frame_id: frame.id, chunk: LONG })
    change(frame, 'Launch', 'Summer sale')

    const refusal = await run('commit_frame_rewrite', { frame_id: frame.id, version })
    expect(refusal.refused).toBe(true)
    expect(refusal.text).toContain('It now has: <h1>Summer sale</h1>')
    expect(frame.html).toContain('Summer sale')
    expect(state.rewriteDrafts.has(frame.id)).toBe(true)

    const named = /with version "(\d+)"/.exec(refusal.text)?.[1]
    expect((await run('commit_frame_rewrite', { frame_id: frame.id, version: named })).refused).toBe(false)
    expect(frame.html).toContain('Redesigned')
  })

  it('keeps the draft of a rewrite that is not stored, to commit again', async () => {
    const frame = adasFrame()
    const { run } = agent()
    const version = versionIn((await run('get_frame_html', { frame_id: frame.id })).text)
    await run('begin_frame_rewrite', { frame_id: frame.id })
    await run('append_frame_rewrite', { frame_id: frame.id, chunk: LONG })

    const other = changeOnItsWay(canvasId)
    const committing = run('commit_frame_rewrite', { frame_id: frame.id, version })
    await expect.poll(() => frame.html).toContain('Redesigned')
    await other.refuse()
    expect((await committing).refused).toBe(true)
    expect(frame.html).toBe(LAUNCH)

    expect((await run('commit_frame_rewrite', { frame_id: frame.id, version })).refused).toBe(false)
    expect(frame.html).toContain('Redesigned')
  })
})
