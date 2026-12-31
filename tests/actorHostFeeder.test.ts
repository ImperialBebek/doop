import { Piscina } from 'piscina'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Actor, Frame, ServerMessage } from '../shared/types.ts'
import type { ActorFrame, CommittedWrite, RenderedFrames, RunResult } from '../actors/actor.ts'
import { activityOf, filedVersions } from './support/persistStandIn.ts'
import { changeOnItsWay } from './support/refusedChange.ts'
import { until } from './support/until.ts'

const actorRows = vi.hoisted(() => new Map<string, Frame>())
vi.mock('../server/db/writes/actorFrameRows.ts', () => ({
  openActorFrames: async (_canvasId: string, known: Frame[]) => ({
    frames: known.flatMap(({ id }) => actorRows.get(id) ?? []),
    held: known.map(({ id }) => id),
    aligned: true,
  }),
  readActorFrameHtml: async (_canvasId: string, ids: string[]) => ids.flatMap((id) => actorRows.get(id) ?? []),
  alignActorFrameRows: async () => {},
}))
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/workspaces/customAgents.ts', () => import('./support/shippedAgents.ts'))
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* the open and a page read reach the actor through the generated client: the played actor */
const current = vi.hoisted(() => ({ actor: undefined as unknown }))
vi.mock('../server/canvas/actor/actorClient.ts', () => ({
  actors: { CanvasActor: { get: () => current.actor, prepareWebsocket: vi.fn() } },
}))

const actions = await import('../server/canvas/actions.ts')
const { logActivity } = await import('../server/canvas/actions/effects.ts')
const { store } = await import('../server/canvas/store.ts')
const settings = await import('../server/canvas/canvasSettings.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const persist = await import('../server/db/persist.ts')
const { canvases } = await import('../server/db/schema.ts')
const { RowBatch } = await import('../server/db/writes/rowBatch.ts')
const { FrameVersionConflict, runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { writeSections } = await import('../server/canvas/sectionWrites.ts')
const host = await import('../server/canvas/actor/actorHost.ts')
import type { Commit, HostActor } from '../server/canvas/actor/actorHost.ts'
import type { CanvasWrite } from '../server/canvas/canvasWrites.ts'
import type { Conn } from '../server/realtime/rooms.ts'
const writers = await import('../server/canvas/actor/actorWriters.ts')
const { openActorCanvas, readActorFrames, closeActorCanvas, isActorFrame, actorCanvasOf, setActorCanvas } =
  await import('../server/canvas/actor/actorFrames.ts')
const { unloadHtml, htmlLoaded, setRenderedHtml } = await import('../server/canvas/frames/frameHtml.ts')
const { runOperation, WorkBudgetError } = await import('../server/canvas/workBudget.ts')
const { deleteComponent } = await import('../server/canvas/components/componentActions.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { openTransaction, restOn } = await import('../server/db/writes/journal.ts')
const { findTypistsThrough } = await import('../server/canvas/frames/frameInUse.ts')
const { joinConnection, leaveConnection, typistIn } = await import('../server/realtime/rooms.ts')
const { MAX_PAGES } = await import('../server/canvas/store.ts')
const { canvasPages } = await import('../shared/pages.ts')

/* The one feeder of an actor canvas (server/canvas/actor/actorHost.ts), against an actor played by the
   test: every revision applied once and in order, a gap read again from the actor, a commit
   that stands whatever its caller does next, documents read to the end and never placeholders,
   a lost reply recovered, frames whose HTML is not loaded, re-rendering after a definition
   changed. tests/actorHost.test.ts holds the host against
   the local one on a real actor. */

const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

type Played = {
  run: ReturnType<typeof vi.fn>
  renderedFrames: ReturnType<typeof vi.fn>
  index: ReturnType<typeof vi.fn>
  frames: ReturnType<typeof vi.fn>
  accessVersion: ReturnType<typeof vi.fn>
  content: ReturnType<typeof vi.fn>
  componentsOf: ReturnType<typeof vi.fn>
  revisionsOf: ReturnType<typeof vi.fn>
}

let played: Played
let canvasId: string
let frameIds: string[]
const sent: ServerMessage[] = []

const fieldsOf = (frame: Frame): Omit<ActorFrame, 'html'> => {
  const { html: _html, rendered: _rendered, ...fields } = frame as Frame & { rendered?: number }
  return { ...fields }
}

/** A commit renaming a frame, as `run` answers it. */
function renamed(frameId: string, name: string, revision: number): Commit {
  const before = fieldsOf(store.getFrame(frameId)!)
  return {
    revision,
    how: { actor: ada, kind: 'write' },
    effects: {
      frames: [
        {
          id: frameId,
          change: 'updated',
          before,
          after: { ...before, name, updatedAt: before.updatedAt + revision },
          htmlChanged: false,
        },
      ],
      designChanged: [],
      activity: [],
      replacedLeftOut: false,
    },
  }
}

beforeEach(() => {
  actorRows.clear()
  filedVersions.length = 0
  sent.length = 0
  actions.wire(
    (_canvasId, message) => void sent.push(message),
    () => {},
  )
  findTypistsThrough(typistIn)
  const canvas = store.createCanvas(`feeder ${Math.random()}`, 'ada')
  canvasId = canvas.id
  frameIds = ['One', 'Two'].map(
    (name) => actions.createFrame(canvasId, { name, html: `<main><h1>${name}</h1></main>` }, ada)!.id,
  )
  played = {
    run: vi.fn(),
    renderedFrames: vi.fn(),
    index: vi.fn(),
    frames: vi.fn(),
    /* the socket an open starts is not under test: it never gets a ticket */
    accessVersion: vi.fn(async () => {
      throw new Error('offline')
    }),
    /* the actor's content as memory holds it, unless a test says otherwise */
    content: vi.fn(async () => ({
      type: 'canvas-content',
      revision: 0,
      components: store
        .getComponents(canvasId)
        .map((def) => ({ id: def.id, rev: def.rev, updatedAt: def.updatedAt, length: 1 })),
      revisions: [],
      tokens: store
        .getTokens(canvasId)
        .map((token) => ({ name: token.name, order: token.order, updatedAt: token.updatedAt, token })),
      settings: { tokenThemes: store.getTokenThemes(canvasId) },
    })),
    componentsOf: vi.fn(async () => []),
    revisionsOf: vi.fn(async () => []),
  }
  current.actor = played
  host.setHostActor(() => played as unknown as HostActor)
  setActorCanvas(canvasId, true)
  writers.noteAppliedBaseline(canvasId, 10)
  host.feederLimits.gapMs = 30
  host.feederLimits.backstopMs = 30
  host.feederLimits.recoverBaseMs = 5
  host.feederLimits.recoverMaxMs = 20
  host.feederLimits.recoverAttempts = 3
})

afterEach(() => {
  closeActorCanvas(canvasId)
  setActorCanvas(canvasId, false)
  vi.restoreAllMocks()
})

const rendered = (frames: ActorFrame[], extra: Partial<RenderedFrames> = {}): RenderedFrames => ({
  revision: 0,
  components: 0,
  frames,
  remaining: [],
  failed: [],
  lost: [],
  ...extra,
})
const actorFrame = (frameId: string, html: string, extra: Partial<ActorFrame> = {}): ActorFrame => ({
  ...fieldsOf(store.getFrame(frameId)!),
  html,
  updatedAt: store.getFrame(frameId)!.updatedAt + 100,
  ...extra,
})

describe('the feeder of an actor canvas', () => {
  it('applies a commit that arrives ahead of an earlier one only once that one is in, each once', async () => {
    const [one] = frameIds
    const later = host.deliver(canvasId, renamed(one!, 'Third', 12))
    /* one turn for anything the delivery would do at once; a timed wait here could outlast the 30 ms gap and
       start a re-read */
    await new Promise((resolve) => setImmediate(resolve))
    expect(store.getFrame(one!)!.name).toBe('One')
    await host.deliver(canvasId, renamed(one!, 'Second', 11))
    await later
    expect(store.getFrame(one!)!.name).toBe('Third')
    expect(writers.appliedRevision(canvasId)).toBe(12)
    /* a revision already in is not applied again */
    await host.deliver(canvasId, renamed(one!, 'Again', 11))
    expect(store.getFrame(one!)!.name).toBe('Third')
    expect(played.index).not.toHaveBeenCalled()
  })

  it('reads memory again from the actor when commits arrive before any baseline is known', async () => {
    /* a canvas whose writer is known before any baseline is (a seed whose answer was lost) */
    const fresh = store.createCanvas(`no baseline ${Math.random()}`, 'ada').id
    const [one, two] = ['One', 'Two'].map(
      (name) => actions.createFrame(fresh, { name, html: `<main><h1>${name}</h1></main>` }, ada)!.id,
    )
    setActorCanvas(fresh, true)
    expect(writers.appliedRevision(fresh)).toBeUndefined()
    const named: Record<string, { name: string; at: number }> = {
      [one!]: { name: 'First', at: store.getFrame(one!)!.updatedAt + 11 },
      [two!]: { name: 'Second', at: store.getFrame(two!)!.updatedAt + 12 },
    }
    played.index.mockResolvedValue({
      type: 'frames-index',
      revision: 12,
      frames: Object.entries(named).map(([id, { at }]) => ({ id, updatedAt: at, htmlLength: 1 })),
    })
    played.renderedFrames.mockImplementation(async (ids: string[]) =>
      rendered(
        ids.map((id) => ({
          ...fieldsOf(store.getFrame(id)!),
          name: named[id]!.name,
          updatedAt: named[id]!.at,
          html: `<main><h1>${named[id]!.name}</h1></main>`,
        })),
      ),
    )
    /* the replies come back in reverse: revision 12 (Two) before 11 (One) */
    const later = host.deliver(fresh, renamed(two!, 'Second', 12))
    const earlier = host.deliver(fresh, renamed(one!, 'First', 11))
    await Promise.all([later, earlier])
    expect(played.index).toHaveBeenCalled()
    expect([store.getFrame(one!)!.name, store.getFrame(two!)!.name]).toEqual(['First', 'Second'])
    expect(writers.appliedRevision(fresh)).toBe(12)
    closeActorCanvas(fresh)
    setActorCanvas(fresh, false)
  })

  it('reads the canvas again from its actor when a gap does not fill', async () => {
    const [one, two] = frameIds
    played.index.mockResolvedValue({
      type: 'frames-index',
      revision: 14,
      frames: [
        { id: one!, updatedAt: store.getFrame(one!)!.updatedAt + 100, htmlLength: 1 },
        { id: two!, updatedAt: store.getFrame(two!)!.updatedAt, htmlLength: 1 },
      ],
    })
    played.renderedFrames.mockImplementation(async () =>
      rendered([actorFrame(one!, '<main><h1>Recovered</h1></main>')]),
    )
    await host.deliver(canvasId, renamed(two!, 'Late', 14))
    expect(played.index).toHaveBeenCalled()
    expect(store.getFrame(one!)!.html).toBe('<main><h1>Recovered</h1></main>')
    expect(writers.appliedRevision(canvasId)).toBe(14)
  })

  /** Postgres refuses the rows of the next commits, `times` times. */
  function refuseRows(times: number) {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(persist, 'saveCanvas').mockImplementation((rows, { id, name, createdAt, updatedAt }) =>
      rows.put(canvases, { id, name, createdAt, updatedAt }),
    )
    const stored = vi.spyOn(RowBatch.prototype, 'store').mockResolvedValue()
    for (let refused = 0; refused < times; refused++) stored.mockRejectedValueOnce(new Error('database unavailable'))
    return stored
  }

  it('keeps a commit whose rows Postgres does not take, and stores them later', async () => {
    const [one] = frameIds
    const commit = renamed(one!, 'Second', 11)
    const stored = refuseRows(1)
    await host.deliver(canvasId, commit)
    expect(store.getFrame(one!)!.name).toBe('Second')
    expect(writers.appliedRevision(canvasId)).toBe(11)
    expect(sent.map(({ type }) => type)).toContain('frame:updated')
    expect(played.renderedFrames).not.toHaveBeenCalled()
    await vi.waitUntil(() => stored.mock.calls.length === 2)
  })

  /** The actor takes the next command, which renames a frame. */
  function takesRename(frameId: string, name: string, by: Actor) {
    const before = fieldsOf(store.getFrame(frameId)!)
    const after = { ...before, name, updatedBy: by.name, updatedAt: before.updatedAt + 50 }
    played.run.mockResolvedValue({
      revision: 11,
      committed: true,
      answer: {
        ok: true,
        revision: 11,
        frame: after,
        htmlLength: 0,
        storedLength: null,
        issues: [],
        changed: [],
        moved: [],
        savedIds: [],
        repaired: false,
        tooLarge: true,
      },
      effects: {
        frames: [{ id: frameId, change: 'updated', before, after, htmlChanged: false }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    } satisfies RunResult)
    return () => runCanvasWrite(canvasId, { type: 'write-frame', frameId, patch: { name }, actor: by })
  }

  it('answers a write the actor has as done, by whoever asked, though its rows are refused', async () => {
    const [one] = frameIds
    const agent: Actor = { name: 'Vega', kind: 'agent', color: '#111111' }
    const rename = takesRename(one!, 'Kept', agent)
    refuseRows(3)
    const answer = await runOperation('an agent renames', canvasId, async () => {
      restOn(canvasId)
      return rename()
    })
    expect(answer).toMatchObject({ id: one, name: 'Kept' })
    expect(store.getFrame(one!)).toMatchObject({ name: 'Kept', updatedBy: 'Vega' })
    expect(sent.filter(({ type }) => type === 'frame:updated')).toMatchObject([{ actor: { name: 'Vega' } }])
    expect(activityOf(canvasId).map(({ actorName }) => actorName)).toContain('Vega')
  })

  it('loses nothing done before a write either when others lose theirs while the actor is at work, and goes on', async () => {
    const rename = takesRename(frameIds[0]!, 'Kept', ada)
    const run = played.run.getMockImplementation() as (...command: unknown[]) => Promise<unknown>
    const other = openTransaction()
    other.run(() => settings.renameCanvas(canvasId, 'Refused'))
    played.run.mockImplementationOnce(async (...command) => {
      refuseRows(1)
      await expect(other.commit()).rejects.toMatchObject({ code: 'not_saved' })
      return run(...command)
    })
    const answer = await runOperation('a tool with three steps', canvasId, async () => {
      restOn(canvasId)
      logActivity(canvasId, ada, 'the first step')
      await rename()
      return rename()
    })
    expect(played.run).toHaveBeenCalledTimes(2)
    expect(answer).toMatchObject({ name: 'Kept' })
    expect(activityOf(canvasId).map(({ message }) => message)).toContain('the first step')
  })

  it.each<[string, (pageId: string) => CanvasWrite]>([
    ['makes a frame there', (pageId) => ({ type: 'create-frame', input: { name: 'New', pageId }, actor: ada })],
    ['moves one there', (pageId) => ({ type: 'frame-meta', frameId: frameIds[0]!, patch: { pageId }, actor: ada })],
  ])('sends nothing on a page that Postgres then refuses, and tells whoever %s so', async (_what, write) => {
    const page = { id: 'refused', name: 'Refused' }
    const other = changeOnItsWay(canvasId, () => {
      actions.setCanvasPages(canvasId, [...canvasPages(store.getCanvas(canvasId)!), page], ada)
    })
    const written = expect(
      runOperation('a write there', canvasId, () => runCanvasWrite(canvasId, write(page.id))),
    ).rejects.toMatchObject({ code: 'not_saved' })
    await other.refuse()
    await written
    expect(played.run).not.toHaveBeenCalled()
  })

  it('does not send a redesign of a frame somebody has begun to type in while it waited', async () => {
    const [one] = frameIds
    const agent: Actor = { name: 'Vega', kind: 'agent', color: '#111111' }
    const other = changeOnItsWay(canvasId)
    const redesign = {
      type: 'write-frame',
      frameId: one!,
      patch: { html: '<h1>New</h1>' },
      replace: true,
      actor: agent,
    }
    const written = expect(
      runOperation('a redesign', canvasId, () => runCanvasWrite(canvasId, redesign as CanvasWrite)),
    ).rejects.toMatchObject({ name: 'FrameInUseError' })
    const typist = { ws: {}, canvasId, presence: { name: 'Ada' }, typing: { frameId: one!, at: Date.now() } } as Conn
    joinConnection(typist)
    await other.take()
    await written
    leaveConnection(typist.ws)
    expect(played.run).not.toHaveBeenCalled()
  })

  it('sends what waited for a commit of others in the order it came in, also what comes in as that ends', async () => {
    const [one, two] = frameIds
    const reached: string[] = []
    played.run.mockImplementation(async (command: unknown) => {
      reached.push(/(?:chunk|name) \d+/.exec(JSON.stringify(command))![0])
      throw new Error('the order is all that counts here')
    })
    const other = changeOnItsWay(canvasId)
    const send = (write: CanvasWrite) =>
      runOperation('a write', canvasId, () => runCanvasWrite(canvasId, write)).catch(() => {})
    const writes: Promise<unknown>[] = []
    let taken: Promise<void> | undefined
    for (let turn = 0; turn < 30; turn++) {
      if (turn === 10) {
        expect(reached).toEqual([])
        taken = other.take()
      }
      writes.push(
        send({ type: 'append-frame-html', frameId: one!, chunk: `chunk ${turn}`, actor: ada, start: turn === 0 }),
        send({ type: 'write-frame', frameId: two!, patch: { name: `name ${turn}` }, actor: ada }),
      )
      await Promise.resolve()
    }
    await Promise.all([taken, ...writes])
    const turns = [...Array(30).keys()]
    expect(reached.filter((what) => what.startsWith('chunk'))).toEqual(turns.map((turn) => `chunk ${turn}`))
    expect(reached.filter((what) => what.startsWith('name'))).toEqual(turns.map((turn) => `name ${turn}`))
  })

  it('answers a comment as not saved with its row, though the actor has its element’s id by then', async () => {
    const [one] = frameIds
    const before = fieldsOf(store.getFrame(one!)!)
    const after = { ...before, updatedAt: before.updatedAt + 1 }
    let revision = 10
    played.run.mockImplementation(async (): Promise<RunResult> => {
      revision++
      return {
        revision,
        committed: true,
        answer: {
          ok: true,
          kind: 'frames',
          revision,
          frames: [after],
          wrote: true,
          elementId: 'abc123',
          issues: [],
          changed: [],
          moved: [],
          savedIds: [],
          tooLarge: false,
        },
        effects: {
          frames: [{ id: one!, change: 'updated', before, after, htmlChanged: false }],
          designChanged: [],
          activity: [],
          replacedLeftOut: false,
        },
      }
    })
    vi.spyOn(persist, 'insertComment')
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockImplementation(async (comment) => [comment])
    vi.spyOn(RowBatch.prototype, 'store').mockResolvedValue()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const comment = () =>
      runOperation('a comment', canvasId, () => {
        restOn(canvasId)
        return actions.addElementComment(one!, { selector: 'body > main', text: 'Bigger' }, 'Ada', 'ada')
      })
    await expect(comment()).rejects.toMatchObject({ code: 'not_saved' })
    await expect(comment()).resolves.toMatchObject({ elementId: 'abc123' })
  })

  it('keeps what the actor committed when the caller throws afterwards', async () => {
    const [one] = frameIds
    const rename = takesRename(one!, 'Kept', ada)
    await expect(
      runOperation('then fails', canvasId, async () => {
        await rename()
        throw new Error('a later step failed')
      }),
    ).rejects.toThrow('a later step failed')
    expect(store.getFrame(one!)!.name).toBe('Kept')
    expect(writers.appliedRevision(canvasId)).toBe(11)
    expect(sent.map((message) => message.type)).toContain('frame:updated')
  })

  it('reads every document the actor has left to give, and never adopts one it could not render', async () => {
    const [one, two] = frameIds
    played.renderedFrames
      .mockResolvedValueOnce(rendered([actorFrame(one!, '<main><h1>New one</h1></main>')], { remaining: [two!] }))
      .mockResolvedValueOnce(
        rendered([actorFrame(two!, '<main data-doop-lost-use></main>')], { failed: [{ id: two!, message: 'budget' }] }),
      )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await host.applyCommittedWrite(canvasId, {
      type: 'committed-write',
      revision: 11,
      source: { kind: 'browser', requestId: 'r', by: ada },
      frames: [
        { id: one!, change: 'updated', updatedAt: 1, htmlChanged: true },
        { id: two!, change: 'updated', updatedAt: 1, htmlChanged: true },
      ],
      designChanged: [one!, two!],
      activity: [],
    })
    expect(played.renderedFrames).toHaveBeenCalledTimes(2)
    expect(played.renderedFrames.mock.calls[1]![0]).toEqual([two!])
    expect(store.getFrame(one!)!.html).toBe('<main><h1>New one</h1></main>')
    expect(store.getFrame(two!)!.html).toBe('<main><h1>Two</h1></main>')
  })

  it.each([
    new Error('fetch failed: ECONNRESET'),
    new Error('reading response', { cause: new Error('ECONNRESET') }),
    Object.assign(new Error('HTTP 200 response body could not be read'), {
      name: 'ActorInvocationError',
      code: 'outcome_unknown',
    }),
  ])('recovers a lost commit reply from its event or the actor’s index after %s', async (failure) => {
    const [one, two] = frameIds
    /* the reply never comes; the command's event stands in for it */
    played.renderedFrames.mockResolvedValue(rendered([actorFrame(one!, '<main><h1>From the event</h1></main>')]))
    await host.applyCommittedWrite(canvasId, {
      type: 'committed-write',
      revision: 11,
      source: { kind: 'command', requestId: 'lost' },
      frames: [{ id: one!, change: 'updated', updatedAt: 1, htmlChanged: true }],
      designChanged: [one!],
      activity: [],
    })
    expect(store.getFrame(one!)!.html).toBe('<main><h1>From the event</h1></main>')

    /* every attempt failed on the way: the canvas is read again from the actor */
    played.run.mockRejectedValue(failure)
    played.index.mockResolvedValue({
      type: 'frames-index',
      revision: 12,
      frames: [
        { id: one!, updatedAt: store.getFrame(one!)!.updatedAt, htmlLength: 1 },
        { id: two!, updatedAt: store.getFrame(two!)!.updatedAt + 100, htmlLength: 1 },
      ],
    })
    played.renderedFrames.mockResolvedValue(rendered([actorFrame(two!, '<main><h1>It landed</h1></main>')]))
    await expect(
      runOperation('write', canvasId, () =>
        runCanvasWrite(canvasId, {
          type: 'write-frame',
          frameId: two!,
          patch: { html: '<h1>It landed</h1>' },
          actor: ada,
        }),
      ),
    ).rejects.toBe(failure)
    expect(played.run).toHaveBeenCalledTimes(host.RUN_ATTEMPTS)
    const requestId = played.run.mock.calls[0]![2].requestId
    expect(requestId).toBeTruthy()
    for (const call of played.run.mock.calls) expect(call[2].requestId).toBe(requestId)
    await vi.waitFor(() => expect(store.getFrame(two!)!.html).toBe('<main><h1>It landed</h1></main>'))
  })

  it('files the section with its screens when the actor commits but all replies fail', async () => {
    const id = frameIds[0]!
    const { x, y } = store.getFrame(id)!
    const after = { x: x + 40, y }
    const sections = [{ id: 'shop', name: 'Shop', ...after, width: 1000, height: 1000 }]
    const frame = actorFrame(id, store.getFrame(id)!.html, after)
    played.renderedFrames.mockResolvedValue(rendered([frame]))
    played.run
      .mockRejectedValue(new Error('ECONNRESET'))
      .mockImplementationOnce(async (_cmd: unknown, _settings: unknown, { requestId }: { requestId: string }) => {
        void host.applyCommittedWrite(canvasId, {
          type: 'committed-write',
          revision: 11,
          source: { kind: 'command', requestId },
          frames: [{ id, change: 'updated', updatedAt: frame.updatedAt, htmlChanged: false }],
          designChanged: [],
          activity: [],
        })
        throw new Error('ECONNRESET')
      })
    const moved = await runOperation('write', canvasId, () =>
      runCanvasWrite(canvasId, {
        type: 'move-frames',
        pageId: canvasPages(store.getCanvas(canvasId)!)[0]!.id,
        frames: [{ id, before: { x, y }, after }],
        actor: ada,
        sections,
      }),
    )
    expect(moved).toMatchObject([after])
    expect(canvasPages(store.getCanvas(canvasId)!)[0]!.sections).toEqual(sections)
  })

  it.each(['recovery', 'late event', 'next edit'])('recovers a lost section move via %s', async (path) => {
    const canvas = store.getCanvas(canvasId)!
    canvas.frameStore = 'actor'
    const id = frameIds[0]!
    const { x, y, html } = store.getFrame(id)!
    const after = { x: x + 40, y }
    const sections = [{ id: 'shop', name: 'Shop', ...after, width: 1000, height: 1000 }]
    const page = () => canvasPages(canvas)[0]!
    const pageId = page().id
    const frame = actorFrame(id, html, after)
    const index = (committed: boolean) => ({
      type: 'frames-index',
      revision: committed ? 11 : 10,
      frames: frameIds.map((key) => ({
        id: key,
        updatedAt: committed && key === id ? frame.updatedAt : store.getFrame(key)!.updatedAt,
        htmlLength: 1,
      })),
      moves: committed
        ? [
            {
              pageId,
              revision: 11,
              requestId: played.run.mock.calls[0]![2].requestId,
              sections: JSON.stringify(sections),
            },
          ]
        : [],
    })
    played.renderedFrames.mockResolvedValue(rendered([frame]))
    played.run.mockRejectedValue(new Error('ECONNRESET'))
    played.index.mockImplementation(async () => index(true))
    if (path === 'late event') played.index.mockResolvedValueOnce(index(false))
    if (path === 'next edit') {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      played.index.mockRejectedValue(new Error('actor unavailable'))
    }
    const prior = { ...sections[0]!, x }
    runOperation('start', canvasId, () => actions.setSections(canvasId, pageId, [prior], ada))
    const move = {
      changes: [{ before: prior, after: sections[0]! }],
      frames: [{ id, before: { x, y }, after }],
    }
    const result = runOperation('write', canvasId, () => writeSections(canvas, pageId, move, ada))
    if (path === 'next edit') {
      await expect(result).rejects.toBeInstanceOf(host.ActorBehindError)
      expect(page().sections).toEqual([prior])
      played.index.mockImplementation(async () => index(true))
      const edit = { changes: [{ before: prior, after: { ...prior, name: 'Stale' } }], frames: [] }
      const stale = await runOperation('rename', canvasId, () => writeSections(canvas, pageId, edit, ada))
      expect(stale).toMatchObject({ ok: false, status: 409, sections })
    } else if (path === 'late event') {
      await expect(result).rejects.toThrow('ECONNRESET')
      await host.applyCommittedWrite(canvasId, {
        type: 'committed-write',
        revision: 11,
        source: { kind: 'command', requestId: played.run.mock.calls[0]![2].requestId, sectionMove: true },
        frames: [{ id, change: 'updated', updatedAt: frame.updatedAt, htmlChanged: false }],
        designChanged: [],
        activity: [],
      })
    } else await expect(result).resolves.toEqual({ ok: true, sections })
    expect(page().sections).toEqual(sections)
    expect(store.getFrame(id)).toMatchObject(after)
    const rename = [{ ...sections[0]!, name: 'Newer name' }]
    runOperation('rename', canvasId, () => actions.setSections(canvasId, pageId, rename, ada))
    await host.recover(canvasId)
    expect(page().sections).toEqual(rename)
  })

  describe('an event standing in for a late reply', async () => {
    const claude: Actor = { name: 'Claude', kind: 'agent', color: '#d97757' }
    type Event = Omit<CommittedWrite, 'type' | 'source'>

    /** Run `command` on the played actor, whose reply never comes: its own event, under the
     *  request id the server sent it with, is applied once the backstop gives up waiting. */
    async function lateReply(command: Parameters<typeof runCanvasWrite>[1], event: Event) {
      played.run.mockImplementationOnce(
        async (_command: unknown, _settings: unknown, options: { requestId: string }) => {
          await host.applyCommittedWrite(canvasId, {
            type: 'committed-write',
            ...event,
            source: { kind: 'command', requestId: options.requestId },
          })
          throw new Error('the reply was lost')
        },
      )
      await expect(runOperation('late', canvasId, () => runCanvasWrite(canvasId, command))).rejects.toThrow(
        'the reply was lost',
      )
    }
    const tasksOn = async (frameId: string) =>
      (await persist.readTasks(canvasId)).filter((task) => task.frameIds?.includes(frameId))
    const lastActivity = () => activityOf(canvasId)[0]!

    it('files a person’s drawing as theirs, never as an agent designing it', async () => {
      const drawn = { ...fieldsOf(store.getFrame(frameIds[0]!)!), id: 'drawn', name: 'Rectangle', updatedBy: 'Ada' }
      played.renderedFrames.mockResolvedValue(rendered([{ ...drawn, html: '<div>drawn</div>' }]))
      await lateReply(
        { type: 'create-frame', input: { id: 'drawn', name: 'Rectangle', html: '<div>drawn</div>' }, actor: ada },
        {
          revision: 11,
          frames: [{ id: 'drawn', change: 'created', after: drawn, htmlChanged: true }],
          designChanged: [],
          activity: [],
        },
      )
      expect(store.getFrame('drawn')?.html).toBe('<div>drawn</div>')
      expect(await tasksOn('drawn')).toEqual([])
      expect(actions.agentWroteFrame('drawn')).toBe(false)
      expect(lastActivity()).toMatchObject({ actorName: 'Ada', actorKind: 'user' })
    })

    it('files an agent’s frame as that agent’s', async () => {
      const made = { ...fieldsOf(store.getFrame(frameIds[0]!)!), id: 'made', name: 'Hero', updatedBy: 'Claude' }
      played.renderedFrames.mockResolvedValue(rendered([{ ...made, html: '<main>hero</main>' }]))
      await lateReply(
        { type: 'create-frame', input: { id: 'made', name: 'Hero', html: '<main>hero</main>' }, actor: claude },
        {
          revision: 11,
          frames: [{ id: 'made', change: 'created', after: made, htmlChanged: true }],
          designChanged: [],
          activity: [],
        },
      )
      expect(actions.agentWroteFrame('made')).toBe(true)
      expect(await tasksOn('made')).toHaveLength(1)
      expect((await tasksOn('made'))[0]!.agentName).toBe('Claude')
    })

    it('files a deletion as by whoever deleted it, not whoever saved the frame last', async () => {
      const [one] = frameIds
      const bob: Actor = { name: 'Bob', kind: 'user', color: '#0a0' }
      await lateReply(
        { type: 'delete-frame', frameId: one!, actor: bob },
        {
          revision: 11,
          frames: [{ id: one!, change: 'deleted', htmlChanged: false }],
          designChanged: [],
          activity: [],
        },
      )
      expect(store.getFrame(one!)).toBeUndefined()
      expect(lastActivity()).toMatchObject({ actorName: 'Bob', actorKind: 'user' })
    })

    it.each([
      ['loaded', false],
      ['not loaded', true],
    ])('files a comment’s stamp into a frame whose HTML is %s as an annotation, not an edit', async (_, unload) => {
      const [one] = frameIds
      const before = fieldsOf(store.getFrame(one!)!)
      if (unload) unloadHtml(store.getFrame(one!)!)
      const activity = activityOf(canvasId).length
      /* the actor's annotation: the version a step on, the author kept */
      const after = { ...before, updatedAt: before.updatedAt + 1 }
      played.renderedFrames.mockResolvedValue(rendered([{ ...after, html: '<main data-doop-id="abc123">one</main>' }]))
      await lateReply(
        { type: 'stamp-element-id', frameId: one!, selector: 'body > main', by: 'Bob', elementId: 'abc123' },
        {
          revision: 11,
          frames: [{ id: one!, change: 'updated', after, htmlChanged: true }],
          designChanged: [],
          activity: [],
        },
      )
      expect(store.getFrame(one!)).toMatchObject({ updatedBy: before.updatedBy, updatedAt: before.updatedAt + 1 })
      expect(before.updatedBy).not.toBe('Bob')
      /* nobody edited the design: no activity line says so */
      expect(activityOf(canvasId)).toHaveLength(activity)
    })

    it('files a sign-off as one, keeping it', async () => {
      const [one] = frameIds
      const before = fieldsOf(store.getFrame(one!)!)
      const approval = {
        status: 'ready_for_dev' as const,
        approvedBy: 'Ada',
        approvedByUserId: 'ada',
        approvedAt: before.updatedAt + 1,
        approvedFrameUpdatedAt: before.updatedAt,
      }
      const after = { ...before, approval, updatedAt: before.updatedAt + 1 }
      await lateReply(
        { type: 'set-approval', frameId: one!, ready: true, user: { id: 'ada', name: 'Ada' } },
        {
          revision: 11,
          frames: [{ id: one!, change: 'updated', after, htmlChanged: false }],
          designChanged: [],
          activity: [],
        },
      )
      expect(store.getFrame(one!)!.approval).toMatchObject({ status: 'ready_for_dev', approvedBy: 'Ada' })
      expect(lastActivity()).toMatchObject({ actorName: 'Ada', actorKind: 'user' })
    })

    it('files a stream step’s event after the backstop as nobody’s, without holding the lane for its run', async () => {
      const [one] = frameIds
      const after = { ...fieldsOf(store.getFrame(one!)!), updatedBy: 'Claude' }
      played.renderedFrames.mockResolvedValue(rendered([{ ...after, html: '<main>streamed</main>' }]))
      let fail!: () => void
      played.run.mockImplementationOnce(
        async (_command: unknown, _settings: unknown, options: { requestId: string }) => {
          void host.applyCommittedWrite(canvasId, {
            type: 'committed-write',
            revision: 11,
            source: { kind: 'command', requestId: options.requestId },
            frames: [{ id: one!, change: 'updated', updatedAt: after.updatedAt + 1, htmlChanged: true }],
            designChanged: [],
            activity: [],
          })
          await new Promise<void>((_resolve, reject) => (fail = () => reject(new Error('the reply was lost'))))
        },
      )
      const running = runOperation('chunk', canvasId, () =>
        runCanvasWrite(canvasId, {
          type: 'append-frame-html',
          frameId: one!,
          chunk: '<main>',
          actor: claude,
          start: true,
        }),
      )
      /* the run is still out: the event is filed once the backstop is up all the same */
      await vi.waitFor(() => expect(store.getFrame(one!)!.html).toBe('<main>streamed</main>'))
      expect(writers.appliedRevision(canvasId)).toBe(11)
      expect(await tasksOn(one!)).toEqual([])
      expect(actions.agentWroteFrame(one!)).toBe(false)
      fail()
      await expect(running).rejects.toThrow('the reply was lost')
    })

    it('files an event of a command nobody awaits as nobody’s, as a person', async () => {
      const drawn = { ...fieldsOf(store.getFrame(frameIds[0]!)!), id: 'other', name: 'Frame', updatedBy: 'Ada' }
      played.renderedFrames.mockResolvedValue(rendered([{ ...drawn, html: '<div>other</div>' }]))
      await host.applyCommittedWrite(canvasId, {
        type: 'committed-write',
        revision: 11,
        source: { kind: 'command', requestId: 'another server' },
        frames: [{ id: 'other', change: 'created', after: drawn, htmlChanged: true }],
        designChanged: [],
        activity: [],
      })
      expect(store.getFrame('other')?.html).toBe('<div>other</div>')
      expect(await tasksOn('other')).toEqual([])
      expect(lastActivity()).toMatchObject({ actorName: 'Anonymous', actorKind: 'user' })
    })
  })

  it('never retries what the actor threw itself', async () => {
    const [one] = frameIds
    const unrenderable = Object.assign(new Error('the frame cannot be rendered whole'), {
      name: 'UnrenderableFrameError',
    })
    played.run.mockRejectedValue(unrenderable)
    await expect(
      runOperation('write', canvasId, () =>
        runCanvasWrite(canvasId, { type: 'write-frame', frameId: one!, patch: { html: '<p/>' }, actor: ada }),
      ),
    ).rejects.toBe(unrenderable)
    expect(played.run).toHaveBeenCalledTimes(1)
  })

  it('takes a commit of a frame whose HTML is not loaded as its fields, and files the version', async () => {
    const [one] = frameIds
    const frame = store.getFrame(one!)!
    const before = fieldsOf(frame)
    unloadHtml(frame)
    await host.deliver(canvasId, {
      revision: 11,
      how: { actor: ada, kind: 'write' },
      effects: {
        frames: [
          {
            id: one!,
            change: 'updated',
            before,
            after: { ...before, name: 'Moved', updatedAt: before.updatedAt + 9 },
            htmlChanged: true,
            replaced: '<main><h1>One</h1></main>',
            replacedLength: 25,
          },
        ],
        designChanged: [one!],
        activity: [],
        replacedLeftOut: false,
      },
    })
    expect(htmlLoaded(store.getFrame(one!)!)).toBe(false)
    expect(store.getFrame(one!)!.name).toBe('Moved')
    expect(played.renderedFrames).not.toHaveBeenCalled()
    expect(filedVersions.map((version) => version.html)).toEqual(['<main><h1>One</h1></main>'])
  })

  async function badge(pad = '', copies = 1) {
    setActorCanvas(canvasId, false)
    const made = await createComponentFromHtml(canvasId, { name: 'Badge', html: '<span class="badge">New</span>' }, ada)
    const frames = Array.from({ length: copies }, () =>
      actions.createFrame(
        canvasId,
        { name: 'Uses', html: '<main><doop-use component="Badge"></doop-use>' + pad + '</main>' },
        ada,
      )!,
    )
    await propagation.whenIdle()
    setActorCanvas(canvasId, true)
    filedVersions.length = 0
    sent.length = 0
    const commit: Commit = {
      revision: 11,
      how: { actor: ada, kind: 'write' },
      answer: {
        ok: true,
        kind: 'components',
        revision: 11,
        result: {
          type: 'update-component',
          component: made.component.id,
          impact: { instances: 1, frames: [], approvals_affected: 0 },
        },
        frames: [],
        issues: {},
        pages: [],
        queued: [],
        savedIds: [made.component.id],
        saved: [
          {
            ...made.component,
            template: made.component.template.replace('New', 'Updated'),
            rev: made.component.rev + 1,
            history: undefined,
          },
        ],
        omitted: 0,
        tooLarge: false,
      },
      effects: { frames: [], designChanged: [], activity: ['updated component “Badge”'], replacedLeftOut: false },
    }
    return { commit, frames, user: frames[0]!, component: made.component }
  }

  it('renders the loaded frames using a definition a commit saved again, memory only', async () => {
    const { commit, user } = await badge()
    const stamp = user.updatedAt
    const wake = vi.spyOn(store, 'wakeHtml')
    await host.deliver(canvasId, commit)
    expect(wake).not.toHaveBeenCalled()
    expect(user.html).toContain('Updated')
    expect(user.updatedAt).toBe(stamp)
    expect(filedVersions).toEqual([])
    expect(sent.some((message) => message.type === 'frame:updated' && message.rerender)).toBe(true)
  })

  const padding = '<p>body</p>'.repeat(3200)

  /** Change memory after dispatch, before the worker can answer. */
  function dispatched() {
    const run = Piscina.prototype.run
    return new Promise<void>((resolve) => {
      vi.spyOn(Piscina.prototype, 'run').mockImplementationOnce(function (this: Piscina, input, options) {
        const pending = run.call(this, input, options)
        resolve()
        return pending
      })
    })
  }

  it('does not write out unrelated compact frames while applying a component commit', async () => {
    const { commit, user } = await badge()
    const canvas = store.getCanvas(canvasId)!
    const view = '<main><i data-doop-instance="unrelated">Other</i></main>'
    const expand = vi.fn(() => view)
    for (let i = 0; i < 150; i++) {
      const frame = { ...user, id: 'unrelated' + i }
      setRenderedHtml(frame, view, expand)
      canvas.frames.push(frame)
    }
    const send = vi.spyOn(Piscina.prototype, 'run')
    await host.deliver(canvasId, commit)
    expect(expand).not.toHaveBeenCalled()
    expect(user.html).toContain('Updated')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('expands an affected compact frame on the worker from its original definitions', async () => {
    const { commit, component, user } = await badge()
    const { wakingMap } = await import('../shared/frameLift.ts')
    const { keepFrameMap, standingMap } = await import('../server/canvas/frames/frameMaps.ts')
    const { forgetView } = await import('../server/canvas/frames/frameHtml.ts')
    component.template = component.template.replace('New', 'New' + 'x'.repeat(4000))
    const uses = Array.from(
      { length: 16 },
      (_, i) => `<doop-use component="${component.id}" id="p${String(i).padStart(5, '0')}"></doop-use>`,
    )
    const { view, map } = wakingMap(`<html><body>${uses.join('')}</body></html>`, [component], user.id)
    user.html = view
    keepFrameMap(user, map)
    expect(standingMap(user)).toBeDefined()
    forgetView(user)
    const work: string[] = []
    const { onOperation } = await import('../server/canvas/workBudget.ts')
    const stop = onOperation({ begin: ({ name }) => work.push(name), end: () => {} })
    try {
      await host.deliver(canvasId, commit)
      expect(work.filter((name) => name.startsWith('write out frame'))).toEqual([])
      expect(user.html).toContain('Updated')
    } finally {
      stop()
    }
  })

  it('prepares a large batch of small frames off-thread and publishes it before the next revision', async () => {
    const { commit, frames, user } = await badge(padding.slice(0, 13200), 3)
    const stamp = user.updatedAt
    const send = vi.spyOn(Piscina.prototype, 'run')
    const wake = vi.spyOn(store, 'wakeHtml')
    const first = host.deliver(canvasId, commit)
    const second = host.deliver(canvasId, renamed(frameIds[0]!, 'Next', 12))
    await Promise.all([first, second])
    expect(send).toHaveBeenCalledTimes(3)
    expect(wake).not.toHaveBeenCalled()
    expect(frames.every((frame) => frame.html.includes('Updated'))).toBe(true)
    expect(user.updatedAt).toBe(stamp)
    expect(filedVersions).toEqual([])
    expect(writers.appliedRevision(canvasId)).toBe(12)
    expect(sent.filter((msg) => msg.type === 'frame:updated').map((msg) => !!msg.rerender)).toEqual([
      true,
      true,
      true,
      false,
    ])
  })

  it('keeps a concurrent memory-only edit and skips a frame unloaded during worker preparation', async () => {
    const { commit, user, frames } = await badge(padding, 2)
    const stamp = user.updatedAt
    const sentToWorker = dispatched()
    const pending = host.deliver(canvasId, commit)
    await Promise.race([sentToWorker, pending])
    expect(writers.appliedRevision(canvasId)).toBe(10)
    expect(sent).toEqual([])
    writers.asFeeder(() => store.rerenderFrame(user.id, user.html.replace('body', 'concurrent')))
    unloadHtml(frames[1]!)
    await pending
    expect(user.updatedAt).toBe(stamp)
    expect(user.html).toContain('concurrent')
    expect(user.html).toContain('Updated')
    expect(htmlLoaded(frames[1]!)).toBe(false)
    expect(sent.filter((msg) => msg.type === 'frame:updated' && msg.rerender)).toHaveLength(1)
  })

  it('requeues an actor propagation turn if the frame changes while rendering', async () => {
    const { user, component } = await badge(padding)
    const sentToWorker = dispatched()
    const pending = runCanvasWrite(canvasId, {
      type: 'propagate-frame',
      frameId: user.id,
      componentIds: [component.id],
      actor: ada,
    })
    await Promise.race([sentToWorker, pending])
    writers.asFeeder(() => store.rerenderFrame(user.id, user.html.replace('body', 'latest')))
    expect(await pending).toEqual({ requeue: true })
    expect(user.html).toContain('latest')
    expect(sent).toEqual([])
  })

  it('retries an actor page read with the new definition if a commit lands during expansion', async () => {
    const { user, commit } = await badge(padding)
    store.getCanvas(canvasId)!.frameStore = 'actor'
    actorRows.set(user.id, { ...user, html: '<main><doop-use component="Badge"></doop-use>' + padding + '</main>' })
    unloadHtml(user)
    const sentToWorker = dispatched()
    const loading = store.load(canvasId)
    await Promise.race([sentToWorker, loading])
    expect(htmlLoaded(user)).toBe(false)
    await host.deliver(canvasId, commit)
    await loading
    expect(user.html).toContain('Updated')
    expect(sent.some((message) => message.type === 'frame:updated' && message.rerender)).toBe(false)
  })

  it('keeps an edit to a later unloaded frame while the first frame renders', async () => {
    const { frames } = await badge(padding, 2)
    const canvas = store.getCanvas(canvasId)!
    canvas.frameStore = 'actor'
    await store.load(canvasId)
    const later = canvas.frames.filter((frame) => frames.includes(frame))[1]!
    const edit = renamed(later.id, 'Newest', 11)
    for (const frame of frames) {
      actorRows.set(frame.id, { ...frame, html: '<main><doop-use component="Badge"></doop-use>' + padding + '</main>' })
      unloadHtml(frame)
    }
    const sentToWorker = dispatched()
    const loading = store.load(canvasId)
    await Promise.race([sentToWorker, loading])
    expect(htmlLoaded(later)).toBe(false)
    await host.deliver(canvasId, edit)
    actorRows.set(later.id, { ...actorRows.get(later.id)!, updatedAt: later.updatedAt, name: 'Newest' })
    await loading
    expect(later.name).toBe('Newest')
    expect(later.html).toContain('New')
  })

  it('expands large stored actor frames off-thread on open and page reload', async () => {
    const { user } = await badge(padding)
    const canvas = store.getCanvas(canvasId)!
    canvas.frameStore = 'actor'
    actorRows.set(user.id, { ...user, html: '<main><doop-use component="Badge"></doop-use>' + padding + '</main>' })
    const send = vi.spyOn(Piscina.prototype, 'run')
    for (let pass = 0; pass < 2; pass++) {
      unloadHtml(user)
      await store.load(canvasId)
      expect(user.html).toContain('New')
      expect(user.html).toContain(padding)
    }
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('the feeder, as reviewed', () => {
  const index = (revision: number, ids: string[] = frameIds) => ({
    type: 'frames-index' as const,
    revision,
    frames: ids.map((id) => ({ id, updatedAt: store.getFrame(id)?.updatedAt ?? 1, htmlLength: 1 })),
  })
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

  it('backs off when a re-read fails, rejects the waiting callers after the last attempt, and recovers later', async () => {
    quiet()
    const [one] = frameIds
    played.index.mockRejectedValue(new Error('the actor is away'))
    /* revision 11 never comes: the gap is read again, and that keeps failing */
    await expect(host.deliver(canvasId, renamed(one!, 'Twelve', 12))).rejects.toBeInstanceOf(host.ActorBehindError)
    const calls = played.index.mock.calls.length
    expect(calls).toBe(host.feederLimits.recoverAttempts)
    /* no spinning: the lane waits at least the capped backoff between reads */
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(played.index.mock.calls.length - calls).toBeLessThanOrEqual(4)
    /* the lane stays recoverable: the next read that works brings memory to the actor */
    played.index.mockResolvedValue(index(13))
    await host.recover(canvasId)
    expect(writers.appliedRevision(canvasId)).toBe(13)
  })

  it('re-reads in the lane, after the commit being applied, never taking a newer frame away or going back', async () => {
    const order: string[] = []
    const made = 'made-by-13'
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    played.renderedFrames.mockImplementation(async () => {
      order.push('commit reads')
      await held
      const fields = fieldsOf(store.getFrame(frameIds[0]!)!)
      return rendered([{ ...fields, id: made, name: 'Made', html: '<p>made</p>', updatedAt: 99 }])
    })
    played.index.mockImplementation(async () => {
      order.push('index')
      /* an index older than the commit that made the frame */
      return index(10)
    })
    const fields = fieldsOf(store.getFrame(frameIds[0]!)!)
    const applying = host.deliver(canvasId, {
      revision: 11,
      how: { actor: ada, kind: 'write' },
      effects: {
        frames: [{ id: made, change: 'created', after: { ...fields, id: made, name: 'Made' }, htmlChanged: false }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    })
    await until(() => order.includes('commit reads'), { interval: 1 })
    const reread = host.recover(canvasId)
    /* recover only queues behind the held commit; one turn would let a re-read beside it start */
    await new Promise((resolve) => setImmediate(resolve))
    expect(order).toEqual(['commit reads'])
    release()
    await applying
    await reread
    expect(order).toEqual(['commit reads', 'index'])
    expect(store.getFrame(made)?.name).toBe('Made')
    expect(writers.appliedRevision(canvasId)).toBe(11)
  })

  it('reads a page of an actor canvas as a plain load: nothing taken in', async () => {
    const [one] = frameIds
    played.index.mockResolvedValue(index(10))
    played.frames.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ ...fieldsOf(store.getFrame(id)!), html: store.getFrame(id)!.html })),
    )
    await openActorCanvas(canvasId, () => true)
    /* the actor moved on meanwhile */
    const newer = { ...fieldsOf(store.getFrame(one!)!), name: 'Newer', updatedAt: 5_000_000_000_000 }
    played.frames.mockResolvedValue([{ ...newer, html: '<main><h1>Newer</h1></main>' }])
    const before = sent.length
    const [read] = await readActorFrames(canvasId, [one!])
    /* the actor's frame as it holds it */
    expect(read!.name).toBe('Newer')
    expect(read!.updatedAt).toBe(newer.updatedAt)
    expect(store.getFrame(one!)!.name).toBe('One')
    expect(sent.length).toBe(before)
  })

  it('refuses a write the actor refuses: nothing is written on the server', async () => {
    const [one] = frameIds
    const name = store.getFrame(one!)!.name
    played.run.mockResolvedValueOnce({ revision: 10, refused: { kind: 'request' } })
    await expect(
      runOperation('rename', canvasId, () =>
        runCanvasWrite(canvasId, { type: 'write-frame', frameId: one!, patch: { name: 'Local' }, actor: ada }),
      ),
    ).rejects.toThrow(/refused the write \(request\)/)
    expect(played.run).toHaveBeenCalledTimes(1)
    expect(store.getFrame(one!)!.name).toBe(name)
  })

  describe('a write that lost to another one', () => {
    /** The actor refuses it: the frame is past the version it names, as of `revision`. */
    function refusedAt(revision: number) {
      const frame = store.getFrame(frameIds[0]!)!
      const refusal = { kind: 'conflict', updatedAt: frame.updatedAt + revision }
      played.run.mockResolvedValueOnce({ revision, committed: false, answer: { ok: false, revision, refusal } })
      return runCanvasWrite(canvasId, {
        type: 'write-frame',
        frameId: frame.id,
        patch: { x: 5 },
        actor: ada,
        ifUpdatedAt: frame.updatedAt,
      }).catch((error: unknown) => error)
    }

    it('is answered with the frame as that one left it, once its commit is in', async () => {
      host.feederLimits.gapMs = 10_000
      const lost = refusedAt(11)
      await vi.waitFor(() => expect(played.run).toHaveBeenCalled())
      await host.deliver(canvasId, renamed(frameIds[0]!, 'Won', 11))
      expect(await lost).toBeInstanceOf(FrameVersionConflict)
      expect(await lost).toMatchObject({ frame: { name: 'Won' } })
      expect(played.index).not.toHaveBeenCalled()
    })

    it('has the canvas read again where that commit does not come', async () => {
      const frame = store.getFrame(frameIds[0]!)!
      const won = { ...actorFrame(frame.id, '<main><h1>Won</h1></main>'), name: 'Won' }
      played.index.mockResolvedValue({
        type: 'frames-index',
        revision: 11,
        frames: frameIds.map((id) => ({
          id,
          updatedAt: id === frame.id ? won.updatedAt : store.getFrame(id)!.updatedAt,
          htmlLength: 1,
        })),
      })
      played.renderedFrames.mockResolvedValue(rendered([won], { revision: 11 }))
      expect(await refusedAt(11)).toMatchObject({ frame: { name: 'Won', html: '<main><h1>Won</h1></main>' } })
    })
  })

  it('takes sign-off as the actor committed it, loaded or not', async () => {
    const [one, two] = frameIds
    const approval = {
      status: 'ready_for_dev' as const,
      approvedBy: 'Ada',
      approvedByUserId: 'u1',
      approvedAt: 1,
      approvedFrameUpdatedAt: 1,
    }
    const signed = (frameId: string, revision: number): Commit => {
      const before = fieldsOf(store.getFrame(frameId)!)
      return {
        revision,
        how: { actor: ada, kind: 'write' },
        effects: {
          frames: [
            {
              id: frameId,
              change: 'updated',
              before,
              after: { ...before, approval, updatedAt: before.updatedAt + 5 },
              htmlChanged: false,
            },
          ],
          designChanged: [],
          activity: [],
          replacedLeftOut: false,
        },
      }
    }
    await host.deliver(canvasId, signed(one!, 11))
    expect(store.getFrame(one!)!.approval?.status).toBe('ready_for_dev')
    const later = signed(two!, 12)
    unloadHtml(store.getFrame(two!)!)
    await host.deliver(canvasId, later)
    expect(store.getFrame(two!)!.approval?.status).toBe('ready_for_dev')
  })

  it('routes a frame the feeder made to the actor, and forgets one it took away', async () => {
    const made = 'routed-frame'
    const fields = fieldsOf(store.getFrame(frameIds[0]!)!)
    played.renderedFrames.mockResolvedValue(
      rendered([{ ...fields, id: made, name: 'Routed', html: '<p>routed</p>', updatedAt: 99 }]),
    )
    await host.deliver(canvasId, {
      revision: 11,
      how: { actor: ada, kind: 'write' },
      effects: {
        frames: [{ id: made, change: 'created', after: { ...fields, id: made, name: 'Routed' }, htmlChanged: false }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    })
    expect(isActorFrame(made)).toBe(true)
    expect(actorCanvasOf(made)).toBe(canvasId)
    await host.deliver(canvasId, {
      revision: 12,
      how: { actor: ada, kind: 'write' },
      effects: {
        frames: [{ id: made, change: 'deleted', before: fieldsOf(store.getFrame(made)!), htmlChanged: false }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    })
    expect(isActorFrame(made)).toBe(false)
  })

  it('tells the room and the activity feed of a change to a frame whose HTML is not loaded', async () => {
    const [one] = frameIds
    const commit = renamed(one!, 'Renamed away', 11)
    unloadHtml(store.getFrame(one!)!)
    const before = sent.length
    await host.deliver(canvasId, commit)
    const message = sent.slice(before).find((entry) => entry.type === 'frame:updated')
    expect(message).toBeDefined()
    expect(Object.getOwnPropertyDescriptor(message!.frame, 'html')).toBeUndefined()
    expect(activityOf(canvasId)[0]!.message).toBe('renamed “One” to “Renamed away”')
  })

  it('takes an event naming no fields for a frame whose HTML is not loaded, never reading its HTML', async () => {
    const [one] = frameIds
    const moved = { ...fieldsOf(store.getFrame(one!)!), name: 'From an event', updatedAt: 9_000_000_000_000 }
    unloadHtml(store.getFrame(one!)!)
    played.renderedFrames.mockResolvedValue(rendered([{ ...moved, html: '<main>new</main>' }]))
    await host.applyCommittedWrite(canvasId, {
      type: 'committed-write',
      revision: 11,
      source: { kind: 'browser', requestId: 'r', by: ada },
      frames: [{ id: one!, change: 'updated', updatedAt: moved.updatedAt, htmlChanged: false }],
      designChanged: [],
      activity: [],
    })
    expect(store.getFrame(one!)!.name).toBe('From an event')
    expect(htmlLoaded(store.getFrame(one!)!)).toBe(false)
  })

  it('rejects the caller when a commit cannot be applied and the re-read fails too', async () => {
    quiet()
    const [one] = frameIds
    played.renderedFrames.mockRejectedValue(new Error('the actor broke'))
    played.index.mockRejectedValue(new Error('still broken'))
    const before = fieldsOf(store.getFrame(one!)!)
    await expect(
      host.deliver(canvasId, {
        revision: 11,
        how: { actor: ada, kind: 'write' },
        effects: {
          frames: [
            {
              id: one!,
              change: 'updated',
              before,
              after: { ...before, updatedAt: before.updatedAt + 1 },
              htmlChanged: true,
            },
          ],
          designChanged: [one!],
          activity: [],
          replacedLeftOut: false,
        },
      }),
    ).rejects.toThrow(/committed the write, but the server's copy is behind/)
    /* the actor answers again: the lane reads it now, leaving no retry behind for a later test */
    played.index.mockResolvedValue(index(11))
    played.renderedFrames.mockResolvedValue(rendered([]))
    await host.recover(canvasId)
  })

  it('keeps a definition’s earlier revisions when the answer does not carry them', async () => {
    setActorCanvas(canvasId, false)
    const made = await createComponentFromHtml(canvasId, { name: 'Chip', html: '<span class="chip">Chip</span>' }, ada)
    setActorCanvas(canvasId, true)
    const held = store.getComponents(canvasId).find((def) => def.id === made.component.id)!
    const { history: _history, ...next } = { ...held, rev: held.rev + 1, template: '<span>Chip 2</span>' }
    await host.deliver(canvasId, {
      revision: 11,
      how: { actor: ada, kind: 'write' },
      answer: {
        ok: true,
        kind: 'components',
        revision: 11,
        result: {
          type: 'update-component',
          component: held.id,
          impact: { instances: 0, frames: [], approvals_affected: 0 },
        },
        frames: [],
        issues: {},
        pages: [],
        queued: [],
        savedIds: [held.id],
        saved: [next],
        omitted: 0,
        tooLarge: false,
      },
      effects: { frames: [], designChanged: [], activity: [], replacedLeftOut: false },
    })
    const now = store.getComponents(canvasId).find((def) => def.id === held.id)!
    expect(now.rev).toBe(held.rev + 1)
    expect(now.history.map((entry) => entry.rev)).toEqual([...held.history.map((entry) => entry.rev), held.rev])
    expect(now.history.at(-1)!.template).toBe(held.template)
  })

  it('asks again for a new frame’s document, and without one takes its fields alone, never a blank design', async () => {
    quiet()
    const fields = fieldsOf(store.getFrame(frameIds[0]!)!)
    const make = (id: string, revision: number): Commit => ({
      revision,
      how: { actor: ada, kind: 'write' },
      effects: {
        frames: [{ id, change: 'created', after: { ...fields, id, name: id }, htmlChanged: false }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    })
    /* the second read gives it */
    played.renderedFrames
      .mockResolvedValueOnce(rendered([], { failed: [{ id: 'late', message: 'busy' }] }))
      .mockResolvedValueOnce(rendered([{ ...fields, id: 'late', name: 'late', html: '<p>late</p>' }]))
    await host.deliver(canvasId, make('late', 11))
    expect(played.renderedFrames).toHaveBeenCalledTimes(2)
    expect(store.getFrame('late')!.html).toBe('<p>late</p>')

    /* it never does: made without HTML, the room told its fields alone */
    played.renderedFrames.mockResolvedValue(rendered([], { failed: [{ id: 'never', message: 'budget' }] }))
    const before = sent.length
    await host.deliver(canvasId, make('never', 12))
    expect(htmlLoaded(store.getFrame('never')!)).toBe(false)
    const created = sent.slice(before).find((entry) => entry.type === 'frame:created')
    expect(Object.getOwnPropertyDescriptor(created!.frame, 'html')).toBeUndefined()
  })

  it('tells the room of a page copy’s large frame by its fields alone, of a small one whole', async () => {
    const words = new Map([
      ['One', 'few'],
      ['Two', 'word '.repeat(10_000)],
    ])
    let copies: ActorFrame[] = []
    played.run.mockImplementation(async (command: { copies: { from: string; to: string }[]; pageId: string }) => {
      copies = command.copies.map(({ from, to }) => {
        const { name } = store.getFrame(from)!
        return actorFrame(from, `<main>${words.get(name)}</main>`, { id: to, pageId: command.pageId })
      })
      return {
        revision: 11,
        committed: true,
        answer: {
          ok: true,
          kind: 'frames',
          revision: 11,
          frames: [],
          wrote: true,
          issues: [],
          changed: [],
          moved: [],
          savedIds: [],
          tooLarge: true,
        },
        effects: {
          frames: copies.map(({ html: _html, ...after }) => ({
            id: after.id,
            change: 'created',
            after,
            htmlChanged: false,
          })),
          designChanged: [],
          activity: [],
          replacedLeftOut: false,
        },
      } satisfies RunResult
    })
    played.renderedFrames.mockImplementation(async () => rendered(copies))
    sent.length = 0
    const pageId = canvasPages(store.getCanvas(canvasId)!)[0]!.id
    await runOperation('copy', canvasId, () => runCanvasWrite(canvasId, { type: 'copy-page', pageId, actor: ada }))
    const told = sent.filter((msg) => msg.type === 'frame:created')
    expect(told.map(({ frame }) => [frame.name, frame.html])).toEqual([
      ['One', '<main>few</main>'],
      ['Two', undefined],
    ])
    /* memory holds both documents */
    expect(copies.map(({ id }) => store.getFrame(id)!.html)).toEqual(copies.map(({ html }) => html))
  })
})

describe('the actor host, as #655 was reviewed', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
  const page = (id: string) => store.getCanvas(canvasId)!.pages?.some((entry) => entry.id === id)

  it('takes a repeated component command’s definition and page from the actor’s content, then answers', async () => {
    const fields = fieldsOf(store.getFrame(frameIds[0]!)!)
    const def = {
      id: 'cmp-lost',
      name: 'Lost',
      template: '<span class="lost">Lost</span>',
      css: '',
      rawCss: '',
      head: [],
      props: [],
      slots: [],
      rev: 1,
      mainFrameId: 'main-lost',
      createdAt: 1,
      updatedAt: 1,
      updatedBy: 'Ada',
    }
    played.run.mockResolvedValue({
      revision: 11,
      committed: true,
      repeated: true,
      answer: {
        ok: true,
        kind: 'components',
        revision: 11,
        result: { type: 'create-component', component: 'cmp-lost', inferred: [] },
        frames: [],
        issues: {},
        pages: ['page-lost'],
        queued: [],
        savedIds: ['cmp-lost'],
        omitted: 0,
        tooLarge: true,
      },
      effects: {
        frames: [
          {
            id: 'main-lost',
            change: 'created',
            after: { ...fields, id: 'main-lost', name: 'Lost', pageId: 'page-lost' },
            htmlChanged: false,
          },
        ],
        designChanged: [],
        activity: ['created component “Lost”'],
        replacedLeftOut: false,
      },
    } satisfies RunResult)
    played.renderedFrames.mockResolvedValue(
      rendered([{ ...fields, id: 'main-lost', name: 'Lost', pageId: 'page-lost', html: '<main>lost</main>' }]),
    )
    played.content.mockResolvedValue({
      type: 'canvas-content',
      revision: 11,
      components: [{ id: 'cmp-lost', rev: 1, updatedAt: 1, length: 1 }],
      revisions: [{ componentId: 'cmp-lost', rev: 0, length: 1 }],
      tokens: [],
      settings: {},
    })
    played.componentsOf.mockResolvedValue([{ id: 'cmp-lost', rev: 1, updatedAt: 1, def }])
    played.revisionsOf.mockResolvedValue([{ componentId: 'cmp-lost', rev: 0, snapshot: { rev: 0, template: '' } }])
    const made = (await runOperation('make', canvasId, () =>
      runCanvasWrite(canvasId, {
        type: 'create-component',
        from: { kind: 'html', name: 'Lost', html: '<span class="lost">Lost</span>' },
        actor: ada,
      }),
    )) as { component: { id: string; history: unknown[] } }
    expect(made.component.id).toBe('cmp-lost')
    expect(made.component.history).toHaveLength(1)
    expect(page('page-lost')).toBe(true)
    expect(store.getFrame('main-lost')!.pageId).toBe('page-lost')
  })

  /** A stream opened by a chunk the actor committed: the server's copy of it as the actor left it. */
  async function openStream(frameId: string, revision: number) {
    const before = fieldsOf(store.getFrame(frameId)!)
    const after = { ...before, updatedAt: before.updatedAt + 1 }
    played.run.mockResolvedValueOnce({
      revision,
      committed: true,
      answer: {
        ok: true,
        kind: 'stream',
        revision,
        applied: true,
        frame: after,
        writes: 1,
        htmlLength: 10,
        storedLength: 10,
        html: '<main><h1>Li',
        stored: '<main><h1>Li',
        issues: [],
        changed: [],
        moved: [],
        adopted: [],
        savedIds: [],
        saved: [],
        started: true,
        stream: {
          actor: { name: 'Doop', kind: 'agent' },
          escaped: false,
          lastActivity: 1234,
          tail: '<main><h1>Li',
          issues: [],
          renames: [],
          baseLength: 5,
          baseHash: 'x',
        },
        tooLarge: false,
      },
      effects: {
        frames: [{ id: frameId, change: 'updated', before, after, htmlChanged: true }],
        designChanged: [frameId],
        activity: [],
        replacedLeftOut: false,
      },
    } satisfies RunResult)
    const doop: Actor = { name: 'Doop', kind: 'agent', color: '#000' }
    await runOperation('chunk', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'append-frame-html', frameId, chunk: '<main><h1>Li', actor: doop, start: true }),
    )
  }

  it('leaves a stream open when the actor did not settle it (a chunk came since it was found idle)', async () => {
    const [one] = frameIds
    await openStream(one!, 11)
    expect(actions.isFrameMidStream(one!)).toBe(true)
    played.run.mockResolvedValueOnce({
      revision: 12,
      committed: true,
      answer: {
        ok: true,
        kind: 'stream',
        revision: 12,
        applied: false,
        writes: 0,
        storedLength: null,
        issues: [],
        changed: [],
        moved: [],
        adopted: [],
        savedIds: [],
        started: false,
        stream: null,
        tooLarge: false,
      },
      effects: { frames: [], designChanged: [], activity: [], replacedLeftOut: false },
    } satisfies RunResult)
    const before = sent.length
    const settled = await runOperation('settle', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'settle-stream', frameId: one!, lastActivity: 1234 }),
    )
    expect(settled).toBe(false)
    expect(actions.isFrameMidStream(one!)).toBe(true)
    expect(sent.slice(before).some((message) => message.type === 'frame:streaming')).toBe(false)
  })

  it('keeps the version of a frame whose stream the actor closed without writing it', async () => {
    const [one] = frameIds
    await openStream(one!, 11)
    const held = fieldsOf(store.getFrame(one!)!)
    played.run.mockResolvedValueOnce({
      revision: 12,
      committed: true,
      answer: {
        ok: true,
        kind: 'stream',
        revision: 12,
        applied: true,
        frame: held,
        writes: 0,
        storedLength: null,
        issues: [],
        changed: [],
        moved: [],
        adopted: [],
        savedIds: [],
        started: false,
        stream: null,
        tooLarge: false,
      },
      effects: {
        frames: [{ id: one!, change: 'updated', before: held, after: held, htmlChanged: false }],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    } satisfies RunResult)
    const settled = await runOperation('settle', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'settle-stream', frameId: one!, lastActivity: 1234 }),
    )
    expect(settled).toBe(true)
    expect(actions.isFrameMidStream(one!)).toBe(false)
    /* a save made against what the actor holds would be a conflict otherwise */
    expect(store.getFrame(one!)!.updatedAt).toBe(held.updatedAt)
  })

  it('refuses a command the actor’s parse budget refused as the server’s own work budget does', async () => {
    const [one] = frameIds
    played.run.mockRejectedValue(
      Object.assign(new Error('it needed more HTML parsed than one piece of work may have parsed'), {
        name: 'ActorInvocationError',
      }),
    )
    const refused = runOperation('PATCH /api/frames/:id', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'write-frame', frameId: one!, patch: { html: '<p/>' }, actor: ada }),
    )
    await expect(refused).rejects.toBeInstanceOf(WorkBudgetError)
    await expect(refused).rejects.toThrow(/“PATCH \/api\/frames\/:id” on canvas .* was stopped: it needed more than/)
    expect(played.run).toHaveBeenCalledTimes(1)
  })

  it('answers a restore with the document the actor replaced', async () => {
    const [one] = frameIds
    filedVersions.push({
      id: 'v1',
      frameId: one!,
      canvasId,
      html: '<main>v</main>',
      htmlBytes: 14,
      width: 640,
      height: 480,
      savedBy: 'Ada',
      savedAt: 1,
    })
    const before = fieldsOf(store.getFrame(one!)!)
    const after = { ...before, updatedAt: before.updatedAt + 3 }
    played.run.mockResolvedValue({
      revision: 11,
      committed: true,
      answer: {
        ok: true,
        kind: 'frames',
        revision: 11,
        frames: [after],
        wrote: true,
        html: '<main>restored</main>',
        htmlLength: 21,
        storedLength: 21,
        stored: '<main>restored</main>',
        issues: [],
        changed: [],
        moved: [],
        savedIds: [],
        replaced: { width: 640, height: 480, htmlLength: 26, html: '<main>the actor had</main>' },
        tooLarge: false,
      },
      effects: {
        frames: [{ id: one!, change: 'updated', before, after, htmlChanged: true }],
        designChanged: [one!],
        activity: [],
        replacedLeftOut: false,
      },
    } satisfies RunResult)
    const restored = (await runOperation('restore', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'restore-version', frameId: one!, versionId: 'v1', actor: ada }),
    )) as { frame: Frame; replaced: { html: string } }
    expect(restored.replaced.html).toBe('<main>the actor had</main>')
    expect(restored.frame.html).toBe('<main>restored</main>')
  })

  it('takes the actor’s page list as it is, a canvas at its most pages included', async () => {
    const fields = fieldsOf(store.getFrame(frameIds[0]!)!)
    const pages = canvasPages(store.getCanvas(canvasId)!)
    await runOperation('pages', canvasId, async () =>
      actions.setCanvasPages(
        canvasId,
        [...pages, ...Array.from({ length: MAX_PAGES - pages.length }, (_, at) => ({ id: `p${at}`, name: `P${at}` }))],
        ada,
      ),
    )
    played.renderedFrames.mockResolvedValue(
      rendered([{ ...fields, id: 'on-new-page', name: 'Main', pageId: 'page-new', html: '<main>m</main>' }]),
    )
    await host.deliver(canvasId, {
      revision: 11,
      how: { actor: ada, kind: 'write' },
      effects: {
        frames: [
          {
            id: 'on-new-page',
            change: 'created',
            after: { ...fields, id: 'on-new-page', pageId: 'page-new' },
            htmlChanged: false,
          },
        ],
        designChanged: [],
        activity: [],
        replacedLeftOut: false,
      },
    })
    expect(page('page-new')).toBe(true)
    expect(store.getFrame('on-new-page')!.pageId).toBe('page-new')
  })

  it('renders memory again for a propagation turn, skipping deleted components and queueing mains built from it', async () => {
    quiet()
    setActorCanvas(canvasId, false)
    const inner = (await createComponentFromHtml(canvasId, { name: 'Inner', html: '<b class="inner">In</b>' }, ada))
      .component
    const outer = (
      await createComponentFromHtml(
        canvasId,
        { name: 'Outer', html: '<div class="outer"><doop-use component="Inner"></doop-use></div>' },
        ada,
      )
    ).component
    await propagation.whenIdle()
    setActorCanvas(canvasId, true)
    const main = outer.mainFrameId!
    const definitions = store.getComponents(canvasId)
    definitions[definitions.indexOf(inner)] = {
      ...inner,
      rev: inner.rev + 1,
      template: inner.template.replace('>In<', '>Changed<'),
    }
    const before = sent.length
    const turn = await runOperation('turn', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'propagate-frame', frameId: main, componentIds: [inner.id], actor: ada }),
    )
    expect(store.getFrame(main)!.html).toContain('Changed')
    expect(turn).toMatchObject({ touched: { id: main } })
    const told = sent.slice(before)
    expect(told.some((message) => message.type === 'component' && message.id === outer.id)).toBe(true)
    await propagation.whenIdle()
    /* a deleted component is followed by nothing */
    setActorCanvas(canvasId, false)
    await runOperation('delete', canvasId, async () => deleteComponent(canvasId, inner.id, ada))
    setActorCanvas(canvasId, true)
    const again = vi.spyOn(Piscina.prototype, 'run')
    const skipped = await runOperation('turn', canvasId, () =>
      runCanvasWrite(canvasId, { type: 'propagate-frame', frameId: main, componentIds: [inner.id], actor: ada }),
    )
    expect(again).not.toHaveBeenCalled()
    again.mockRestore()
    expect(skipped).toEqual({})
  })
})

describe('an agent’s write into a frame the actor holds an open stream for', () => {
  const codex: Actor = { name: 'Codex', kind: 'agent', color: '#111' }
  const streaming = 'Claude is streaming this frame'
  const edited = '<main><h1>Edited</h1></main>'
  const lastActivity = 1234

  const edit = (frameId: string) =>
    runOperation('edit', canvasId, () =>
      runCanvasWrite(canvasId, {
        type: 'edit-frame-html',
        frameId,
        find: 'One',
        replace: 'Edited',
        actor: codex,
        inline: 'mcp',
      }),
    )
  const commands = () => played.run.mock.calls.map(([command]) => command as { type: string; lastActivity?: number })

  /** The actor as a restart of its server leaves it: the frame's stream is its own alone, abandoned from the start or
   *  sent to again (`goesOn`), and stays until one of `ends` closes it. */
  function holdStream(frameId: string, { ends = ['settle-stream', 'close-stream'], goesOn = false } = {}) {
    let open = true
    let revision = 10
    const before = fieldsOf(store.getFrame(frameId)!)
    const nothing = { frames: [], designChanged: [], activity: [], replacedLeftOut: false }
    const ofStream = { issues: [], changed: [], moved: [], adopted: [], savedIds: [], started: false, stream: null }
    played.run.mockImplementation(async ({ type }: { type: string }): Promise<RunResult> => {
      if (type !== 'edit-frame-html') {
        if (!ends.includes(type)) throw new Error(`no ${type}`)
        open = goesOn
        const answer = { ok: true, kind: 'stream', revision: ++revision, applied: !goesOn } as const
        const written = { ...ofStream, writes: 0, storedLength: null, tooLarge: false }
        return { revision, committed: true, answer: { ...answer, ...written }, effects: nothing }
      }
      if (open) {
        const abandoned = revision === 10 ? { abandoned: { frameId, lastActivity } } : {}
        const refusal = { kind: 'refused', message: streaming, ...abandoned } as const
        return { revision, committed: false, answer: { ok: false, revision, refusal } }
      }
      const after = { ...before, updatedAt: before.updatedAt + 5, updatedBy: codex.name }
      const answer = { ok: true, revision: ++revision, frame: after, html: edited, stored: edited } as const
      const lengths = { htmlLength: edited.length, storedLength: edited.length, tooLarge: false, repaired: false }
      const effects = { frames: [{ id: frameId, change: 'updated', before, after, htmlChanged: true } as const] }
      return {
        revision,
        committed: true,
        answer: { ...answer, ...lengths, issues: [], changed: [], moved: [], savedIds: [], saved: [] },
        effects: { ...nothing, ...effects, designChanged: [frameId] },
      }
    })
  }

  it('settles an abandoned stream, then sends the write again', async () => {
    const [one] = frameIds
    holdStream(one!)
    expect(await edit(one!)).toMatchObject({ ok: true })
    expect(commands()).toMatchObject([
      { type: 'edit-frame-html' },
      { type: 'settle-stream', frameId: one, lastActivity },
      { type: 'edit-frame-html' },
    ])
    expect(store.getFrame(one!)!.html).toBe(edited)
    /* whoever had the frame open hears that nobody streams into it any more */
    expect(sent).toContainEqual(expect.objectContaining({ type: 'frame:streaming', frameId: one, active: false }))
  })

  it('closes one that cannot be settled, and rejects the write only when that fails too', async () => {
    const [one] = frameIds
    vi.spyOn(console, 'error').mockImplementation(() => {})
    holdStream(one!, { ends: ['close-stream'] })
    expect(await edit(one!)).toMatchObject({ ok: true })
    expect(commands().map(({ type }) => type)).toEqual([
      'edit-frame-html',
      'settle-stream',
      'close-stream',
      'edit-frame-html',
    ])

    played.run.mockClear()
    holdStream(one!, { ends: [] })
    await expect(edit(one!)).rejects.toThrow('no close-stream')
    expect(commands().map(({ type }) => type)).toEqual(['edit-frame-html', 'settle-stream', 'close-stream'])
  })

  it('refuses the write when a chunk came before the stream was settled', async () => {
    const [one] = frameIds
    holdStream(one!, { goesOn: true })
    await expect(edit(one!)).rejects.toThrow(streaming)
    expect(commands().map(({ type }) => type)).toEqual(['edit-frame-html', 'settle-stream', 'edit-frame-html'])
    expect(store.getFrame(one!)!.html).toBe('<main><h1>One</h1></main>')
  })
})

describe('an actor canvas’s index ahead of memory on a reconnect', () => {
  it('waits the feeder’s grace, so a reply on its way is filed with its attribution, and reads nothing', async () => {
    host.catchUpTo(canvasId, 11)
    /* the command's own reply arrives inside the grace */
    await host.deliver(canvasId, renamed(frameIds[0]!, 'Renamed by Ada', 11))
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(played.index).not.toHaveBeenCalled()
    expect(store.getFrame(frameIds[0]!)?.name).toBe('Renamed by Ada')
    expect(sent.some((message) => message.type === 'frame:updated')).toBe(true)
  })

  it('reads memory again from the actor when it is still behind after the grace', async () => {
    played.index.mockImplementation(async () => ({
      type: 'frames-index',
      revision: 12,
      frames: frameIds.map((id) => ({ id, updatedAt: store.getFrame(id)!.updatedAt, htmlLength: 10 })),
    }))
    /* the grace timer is held here, so the test says when it fires: the clock is not measured
       (under load a timer fires a few ms early by performance.now(), since the event loop's own
       clock is the one it was set against) */
    const held: { fire: () => void; ms: number | undefined }[] = []
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fire: () => void, ms?: number) => {
      held.push({ fire, ms })
      return { unref() {} }
    }) as unknown as typeof setTimeout)
    host.catchUpTo(canvasId, 12)
    timers.mockRestore()
    expect(held.map((timer) => timer.ms)).toEqual([host.feederLimits.gapMs])
    /* nothing is read ahead of the grace, in this turn or in work queued behind it */
    await new Promise((resolve) => setTimeout(resolve, host.feederLimits.gapMs * 2))
    expect(played.index).not.toHaveBeenCalled()
    held[0]!.fire()
    await vi.waitFor(() => expect(played.index).toHaveBeenCalled())
    await vi.waitFor(() => expect(writers.appliedRevision(canvasId)).toBe(12))
  })
})
