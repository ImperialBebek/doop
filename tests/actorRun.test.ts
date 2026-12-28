import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type { ActorFrame, DryRunCommand, DryRunSettings, RunResult } from '../actors/actor'

/* A canvas command run for real in its actor (`CanvasActor.run`): committed whole or not at all; a repeated request id answered as
   it was the first time; and, beside the answer, what the server files. Against the local actor
   runtime (`bun run test:actors`); skipped without one. tests/actorRuns.fast.test.ts holds the
   effects in process. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const PAGE = 'page-1'
const SETTINGS: DryRunSettings = { leanFrames: true, compactFrames: true, fonts: [], pages: [PAGE] }

const stored = (canvasId: string, id: string, html: string): ActorFrame => ({
  id,
  canvasId,
  pageId: PAGE,
  name: id,
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  html,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
  approval: {
    status: 'ready_for_dev',
    approvedBy: 'Ada',
    approvedByUserId: 'u',
    approvedAt: 1,
    approvedFrameUpdatedAt: 1,
  },
})

const committed = (result: RunResult) => {
  if (!('committed' in result) || !result.committed) throw new Error(`not committed: ${JSON.stringify(result)}`)
  return result
}

describe.skipIf(!ACTORS)('a canvas command run for real in its actor', { timeout: 120_000 }, () => {
  /** An actor seeded with one signed-off frame. */
  const seeded = async () => {
    const canvasId = `run-${randomUUID()}`
    const actor = actors.CanvasActor.get(canvasId)
    const frames = [stored(canvasId, 'shown', '<main><h1>Hi</h1></main>')]
    await actor.seed({ frames, components: [], revisions: [], tokens: [], settings: {} }, { seedId: 's', done: true })
    return { canvasId, actor }
  }
  const edit = (find: string, replace: string): DryRunCommand => ({
    type: 'edit-frame-html',
    frameId: 'shown',
    find,
    replace,
    by: 'Ada',
    inline: 'mcp',
  })

  it('refuses a command without a request id', async () => {
    const { actor } = await seeded()
    await expect(actor.run(edit('Hi', 'Hello'), SETTINGS, {} as never)).rejects.toThrow(/request id/)
    expect((await actor.frames(['shown']))[0]!.html).toBe('<main><h1>Hi</h1></main>')
    committed(await actor.run(edit('Hi', 'Hello'), SETTINGS, { requestId: 'any' }))
    expect((await actor.frames(['shown']))[0]!.html).toBe('<main><h1>Hello</h1></main>')
  })

  it('commits an edit, moves the revision on, and answers what the server files', async () => {
    const { actor } = await seeded()
    const before = await actor.index()
    const result = committed(await actor.run(edit('<h1>Hi</h1>', '<h1>Hello</h1>'), SETTINGS, { requestId: 'edit' }))
    expect(result.revision).toBe(before.revision + 1)
    expect(result.answer).toMatchObject({
      ok: true,
      revision: before.revision + 1,
      html: '<main><h1>Hello</h1></main>',
    })
    expect(result.effects).toMatchObject({
      frames: [
        {
          id: 'shown',
          change: 'updated',
          htmlChanged: true,
          replaced: '<main><h1>Hi</h1></main>',
          before: { approval: { status: 'ready_for_dev' } },
        },
      ],
      designChanged: ['shown'],
      replacedLeftOut: false,
    })
    /* sign-off withdrawn in the same transaction as the design change */
    const [frame] = await actor.frames(['shown'])
    expect(frame!.html).toBe('<main><h1>Hello</h1></main>')
    expect(frame!.approval?.status).not.toBe('ready_for_dev')
    expect((await actor.index()).revision).toBe(before.revision + 1)
  })

  it('answers a repeated request id as it did the first time, without running it again', async () => {
    const { actor } = await seeded()
    const first = committed(await actor.run(edit('Hi', 'Hello'), SETTINGS, { requestId: 'once' }))
    const again = committed(await actor.run(edit('Hi', 'Hello'), SETTINGS, { requestId: 'once' }))
    /* the same commit, kept without its documents: the HTML and what it replaced are read again */
    expect(again).toMatchObject({ repeated: true, revision: first.revision, answer: { ok: true, tooLarge: true } })
    expect(again.answer).not.toHaveProperty('html')
    expect(again.effects.frames.map(({ id, change, htmlChanged }) => ({ id, change, htmlChanged }))).toEqual(
      first.effects.frames.map(({ id, change, htmlChanged }) => ({ id, change, htmlChanged })),
    )
    expect(again.effects.frames[0]).not.toHaveProperty('replaced')
    expect(again.effects.replacedLeftOut).toBe(true)
    expect((await actor.index()).revision).toBe(first.revision)
    /* the same id for another command is refused */
    expect(await actor.run(edit('Hello', 'Hey'), SETTINGS, { requestId: 'once' })).toMatchObject({
      refused: { kind: 'request' },
    })
    expect((await actor.frames(['shown']))[0]!.html).toBe('<main><h1>Hello</h1></main>')
  })

  it('commits nothing for a refusal of the command’s own, nor for a name a library may publish', async () => {
    const { actor } = await seeded()
    const before = await actor.index()
    const refused = await actor.run(edit('<h2>', ''), SETTINGS, { requestId: 'refused' })
    expect(refused).toEqual({
      revision: before.revision,
      committed: false,
      answer: { ok: false, revision: before.revision, refusal: { kind: 'not_found' } },
    })
    const needs = await actor.run(
      { type: 'write-frame', frameId: 'shown', patch: { html: '<doop-use component="Shared"></doop-use>' }, by: 'Ada' },
      SETTINGS,
      { requestId: 'needs' },
    )
    expect(needs).toMatchObject({
      committed: false,
      answer: { ok: false, refusal: { kind: 'needs', names: ['Shared'] } },
    })
    expect(await actor.index()).toEqual(before)
    /* nothing kept under a refused request id: the same id runs again, and lands */
    committed(await actor.run(edit('Hi', 'Hello'), SETTINGS, { requestId: 'refused' }))
  })

  it('creates and deletes frames, and answers the activity a component command says', async () => {
    const { actor } = await seeded()
    const made = committed(
      await actor.run(
        { type: 'create-frame', frameId: 'made', input: { name: 'Made', html: '<p>made</p>' }, by: 'Ada' },
        SETTINGS,
        { requestId: 'create' },
      ),
    )
    expect(made.effects.frames).toEqual([expect.objectContaining({ id: 'made', change: 'created' })])
    const component = committed(
      await actor.run(
        {
          type: 'create-component',
          from: { kind: 'html', name: 'Badge', html: '<span class="badge">New</span>' },
          by: 'Ada',
          ids: { components: ['cbadge00001'], frames: ['mainframe1'], page: 'page-comp', seed: 'seed-1' },
        } as DryRunCommand,
        SETTINGS,
        { requestId: 'component' },
      ),
    )
    expect(component.effects.activity).toEqual(['created component “Badge”'])
    expect((await actor.content()).components.map((entry) => entry.id)).toContain('cbadge00001')
    const deleted = committed(
      await actor.run({ type: 'delete-frame', frameId: 'made', by: 'Ada' }, SETTINGS, { requestId: 'delete' }),
    )
    expect(deleted.effects.frames).toEqual([expect.objectContaining({ id: 'made', change: 'deleted' })])
    expect(await actor.frames(['made'])).toEqual([])
  })

  it('files the design a stream replaced as the frame was stored, its instances as references', async () => {
    const { actor } = await seeded()
    committed(
      await actor.run(
        {
          type: 'create-component',
          from: { kind: 'html', name: 'Badge', html: '<span class="badge">New</span>' },
          by: 'Ada',
          ids: { components: ['cbadge00002'], frames: ['mainframe2'], page: 'page-comp', seed: 'seed-2' },
        } as DryRunCommand,
        SETTINGS,
        { requestId: 'component' },
      ),
    )
    committed(
      await actor.run(
        {
          type: 'write-frame',
          frameId: 'shown',
          patch: { html: '<main><doop-use component="Badge"></doop-use></main>' },
          by: 'Ada',
        },
        SETTINGS,
        { requestId: 'use' },
      ),
    )
    const [before] = await actor.frames(['shown'])
    expect(before!.html).toContain('<doop-use')
    const streamed = committed(
      await actor.run(
        {
          type: 'append-frame-html',
          frameId: 'shown',
          chunk: '<main><h1>Over</h1></main>',
          actor: { name: 'Doop' },
          start: true,
          done: true,
        },
        SETTINGS,
        { requestId: 'stream' },
      ),
    )
    expect(streamed.effects.frames).toEqual([
      expect.objectContaining({ id: 'shown', htmlChanged: true, replaced: before!.html }),
    ])
  })
})
