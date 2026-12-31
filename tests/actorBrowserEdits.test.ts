import { socketText } from '../server/lib/socketText.ts'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type {
  ActorFont,
  ActorFrame,
  CommittedWrite,
  DryRunCommand,
  DryRunSettings,
  EditAnswer,
  EditError,
  FramesEvent,
  RunResult,
} from '../actors/actor'
import { until } from './support/until.ts'

/* A browser's edit on a canvas whose writer is its actor (.context/reference/actor-writes.md):
   run as the `write-frame` command the app API's save runs, with the settings the
   server sent (`configure`), answered to that browser and pushed to every socket as a
   `committed-write` from the browser.
   Against the local actor runtime (`bun run test:actors`); skipped without one. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const PAGE = 'page-1'
const FONT: ActorFont = {
  id: 'font-1',
  family: 'Brand Sans',
  weight: '400',
  style: 'normal',
  format: 'woff2',
  url: '/a/brand-sans.woff2',
  fileName: 'brand-sans.woff2',
  size: 1000,
  createdAt: 1,
}
const SETTINGS: DryRunSettings = { leanFrames: true, compactFrames: true, fonts: [FONT], pages: [PAGE] }
const ADA = { name: 'Ada', kind: 'user' as const, color: '#ff0000' }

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

const frameFields = ({ html: _html, ...fields }: ActorFrame) => fields

const committed = (result: RunResult) => {
  if (!('committed' in result) || !result.committed) throw new Error(`not committed: ${JSON.stringify(result)}`)
  return result
}

describe.skipIf(!ACTORS)('a browser’s edit on a canvas its actor writes', { timeout: 120_000 }, () => {
  /** An actor seeded with two signed-off frames, configured unless asked not. */
  const canvas = async ({ configure = true } = {}) => {
    const canvasId = `edits-${randomUUID()}`
    const actor = actors.CanvasActor.get(canvasId)
    const frames = ['one', 'two'].map((id) => stored(canvasId, id, '<main><h1>Hi</h1></main>'))
    await actor.seed({ frames, components: [], revisions: [], tokens: [], settings: {} }, { seedId: 's', done: true })
    if (configure) await actor.configure(SETTINGS, { version: 1 })
    return { canvasId, actor }
  }

  it('sends inline files to the app API without committing them over the socket', async () => {
    const { canvasId, actor } = await canvas()
    const browser = await socket(canvasId)
    try {
      const before = await actor.index()
      const html = '<img src="data:image/png;base64,iVBORw0KGgo=">'
      expect(await browser.edit('one', { html })).toMatchObject({ type: 'error', code: 'refused' })
      expect((await actor.index()).revision).toBe(before.revision)
      expect((await actor.frames(['one']))[0]?.html).toBe('<main><h1>Hi</h1></main>')
    } finally {
      browser.close()
    }
  })

  it('commits the edit as a command, answers the frame and tells every socket who wrote it', async () => {
    const { canvasId, actor } = await canvas()
    const follower = await socket(canvasId, true)
    const browser = await socket(canvasId)
    const before = await actor.index()
    const answer = await browser.edit('one', { html: '<main><h1>Typed</h1></main>', name: 'Typed' })
    expect(answer).toMatchObject({
      type: 'edited',
      revision: before.revision + 1,
      frame: { id: 'one', name: 'Typed', html: '<main><h1>Typed</h1></main>', updatedBy: 'Ada' },
    })
    /* in the actor, sign-off withdrawn in the same transaction */
    const [frame] = await actor.frames(['one'])
    expect(frame).toMatchObject({ name: 'Typed', html: '<main><h1>Typed</h1></main>' })
    expect(frame!.approval?.status).toBe('needs_review')
    /* the server's follower hears it as a committed write from the browser */
    const event = await follower.committed((e) => e.type === 'committed-write' && e.source.kind === 'browser')
    expect(event).toEqual({
      type: 'committed-write',
      revision: before.revision + 1,
      source: { kind: 'browser', requestId: expect.any(String), by: ADA },
      /* each frame's fields ride the event, never its document */
      frames: [
        {
          id: 'one',
          change: 'updated',
          updatedAt: frame!.updatedAt,
          htmlChanged: true,
          after: { ...frameFields(frame!), approval: expect.objectContaining({ status: 'needs_review' }) },
        },
      ],
      designChanged: ['one'],
      activity: [],
    })
    /* the event carries no document: what the edit replaced is read by its revision */
    expect(await actor.replacedHtml(event.revision, ['one', 'two'])).toEqual([
      { frameId: 'one', html: '<main><h1>Hi</h1></main>', width: 400, height: 300, updatedAt: 1, updatedBy: 'Ada' },
    ])
    expect(await actor.replacedHtml(event.revision - 1, ['one'])).toEqual([])
    browser.close()
    follower.close()
  })

  it('refuses a version-checked edit the frame moved past, with the frame as it stands', async () => {
    const { canvasId, actor } = await canvas()
    const browser = await socket(canvasId)
    const first = await browser.edit('one', { x: 10 }, 1)
    expect(first).toMatchObject({ type: 'edited', frame: { x: 10 } })
    const updatedAt = (first as EditAnswer).frame!.updatedAt
    const stale = await browser.edit('one', { x: 20 }, 1)
    expect(stale).toMatchObject({
      type: 'error',
      code: 'conflict',
      frame: { id: 'one', x: 10, updatedAt, html: '<main><h1>Hi</h1></main>' },
    })
    expect((await actor.frames(['one']))[0]!.x).toBe(10)
    /* the current version lands, and a rotation, which only the actor's writer takes */
    expect(await browser.edit('one', { x: 30, rotation: 15 }, updatedAt)).toMatchObject({
      type: 'edited',
      frame: { x: 30, rotation: 15 },
    })
    /* a page move is the app API's, which holds the page list current */
    expect(await browser.edit('one', { pageId: PAGE })).toMatchObject({ type: 'error', code: 'refused' })
    browser.close()
  })

  it('sends a name the canvas lacks, an unknown field and an unconfigured canvas back to the app API', async () => {
    const { canvasId, actor } = await canvas({ configure: false })
    const browser = await socket(canvasId)
    expect(await browser.edit('one', { html: '<p>x</p>' })).toMatchObject({ code: 'unconfigured' })
    expect(await actor.editSettingsHeld()).toBeNull()
    await actor.configure(SETTINGS, { version: 5 })
    /* an older version does not replace a newer one, nor does the same one */
    expect(await actor.configure({ ...SETTINGS, fonts: [] }, { version: 4 })).toEqual({ version: 5, kept: false })
    expect(await actor.configure({ ...SETTINGS, fonts: [] }, { version: 5 })).toMatchObject({ kept: false })
    expect((await actor.editSettingsHeld())?.settings.fonts).toHaveLength(1)
    const before = await actor.index()
    expect(await browser.edit('one', { html: '<doop-use component="Shared"></doop-use>' })).toMatchObject({
      type: 'error',
      code: 'needs',
      names: ['Shared'],
    })
    expect(await browser.edit('one', { approval: null })).toMatchObject({ code: 'refused' })
    expect(await actor.index()).toEqual(before)
    browser.close()
    /* a read-only socket is refused */
    const viewer = await socket(canvasId, true)
    expect(await viewer.edit('one', { x: 1 })).toMatchObject({ code: 'refused' })
    viewer.close()
  })

  it('answers an edit retried under its request id as committed, without writing it twice', async () => {
    const { canvasId, actor } = await canvas()
    const browser = await socket(canvasId)
    const requestId = randomUUID()
    const first = await browser.edit('one', { html: '<main><h1>Once</h1></main>' }, 1, requestId)
    expect(first).toMatchObject({ type: 'edited', frame: { html: '<main><h1>Once</h1></main>' } })
    const after = await actor.index()
    /* the answer was lost: the browser sends it again, on a socket and under the same version check */
    const again = await browser.edit('one', { html: '<main><h1>Once</h1></main>' }, 1, requestId)
    expect(again).toMatchObject({
      type: 'edited',
      repeated: true,
      revision: (first as EditAnswer).revision,
      frame: { html: '<main><h1>Once</h1></main>' },
    })
    /* and through the app API, which hands it to the actor under that id */
    const through = await actor.browserEdit(
      { frameId: 'one', patch: { html: '<main><h1>Once</h1></main>' }, ifUpdatedAt: 1, requestId, by: ADA },
      SETTINGS,
    )
    expect(through).toMatchObject({
      reply: { type: 'edited', repeated: true },
      event: { type: 'committed-write', revision: (first as EditAnswer).revision, source: { requestId } },
    })
    expect(await actor.index()).toEqual(after)
    /* the same id with another edit is refused */
    expect(await browser.edit('one', { x: 3 }, undefined, requestId)).toMatchObject({ code: 'refused' })
    browser.close()
  })

  it('straightens a frame for a rotation of null, as the app API does, and normalises any other', async () => {
    const { canvasId, actor } = await canvas()
    const browser = await socket(canvasId)
    expect(await browser.edit('one', { rotation: 370 })).toMatchObject({ frame: { rotation: 10 } })
    const straight = await browser.edit('one', { rotation: null })
    expect(straight).toMatchObject({ type: 'edited' })
    expect((straight as EditAnswer).frame?.rotation).toBeUndefined()
    expect((await actor.frames(['one']))[0]!.rotation).toBeUndefined()
    browser.close()
  })

  it('answers an edit that left the HTML alone with its fields and version, rendering nothing', async () => {
    const { canvasId, actor } = await canvas()
    const browser = await socket(canvasId)
    const moved = await browser.edit('one', { x: 42, name: 'Moved' })
    expect(moved).toMatchObject({ type: 'edited', frame: { id: 'one', x: 42, name: 'Moved' } })
    /* the browser keeps its own copy of the document */
    expect('html' in (moved as EditAnswer).frame!).toBe(false)
    expect((moved as EditAnswer).frame!.updatedAt).toBe((await actor.frames(['one']))[0]!.updatedAt)
    /* and nothing it replaced is kept, since it replaced no HTML */
    expect(await actor.replacedHtml((moved as EditAnswer).revision, ['one'])).toEqual([])
    browser.close()
  })

  it('forgets the edits it kept by request id and the HTML they replaced when the canvas is deleted', async () => {
    const { canvasId, actor } = await canvas()
    const browser = await socket(canvasId)
    const requestId = randomUUID()
    const first = (await browser.edit('one', { html: '<main><h1>Gone</h1></main>' }, 1, requestId)) as EditAnswer
    expect(await actor.replacedHtml(first.revision, ['one'])).toHaveLength(1)
    browser.close()
    await actor.destroy()
    expect(await actor.replacedHtml(first.revision, ['one'])).toEqual([])
    /* a retry under that id is no longer answered as committed */
    const retried = await actor.browserEdit(
      { frameId: 'one', patch: { html: '<main><h1>Gone</h1></main>' }, ifUpdatedAt: 1, requestId, by: ADA },
      SETTINGS,
    )
    expect(JSON.stringify(retried)).not.toContain('"repeated":true')
  })

  it('runs an edit the app API hands over that never reached the socket, with the server’s settings', async () => {
    const { actor } = await canvas({ configure: false })
    const done = await actor.browserEdit(
      { frameId: 'two', patch: { name: 'Handed over' }, requestId: randomUUID(), by: ADA },
      SETTINGS,
    )
    expect(done).toMatchObject({
      reply: { type: 'edited', frame: { name: 'Handed over' } },
      event: { source: { kind: 'browser' }, frames: [{ id: 'two', htmlChanged: false }] },
    })
  })

  it('stores a browser’s edit with an instance, a token and a library font as the command path stores it', async () => {
    const { canvasId, actor } = await canvas()
    const run = async (command: DryRunCommand, requestId: string) =>
      committed(await actor.run(command, SETTINGS, { requestId }))
    await run(
      {
        type: 'create-component',
        from: { kind: 'html', name: 'Badge', html: '<span class="badge">New</span>' },
        by: 'Ada',
        ids: { components: ['cbadge00001'], frames: ['mainframe1'], page: 'page-comp', seed: 'seed-1' },
      },
      'component',
    )
    await run({ type: 'create-tokens', tokens: [{ name: 'brand', type: 'color', value: '#ff0000' }], by: 'Ada' }, 't')
    const html =
      '<html><head><style>h1 { color: var(--brand); font-family: "Brand Sans" }</style></head>' +
      '<body><h1>Hi</h1><doop-use component="Badge"></doop-use></body></html>'
    const browser = await socket(canvasId)
    expect(await browser.edit('one', { html })).toMatchObject({ type: 'edited' })
    browser.close()
    await run({ type: 'write-frame', frameId: 'two', patch: { html }, by: 'Ada' }, 'write')
    const [one, two] = await actor.frames(['one', 'two'])
    /* the same but for the instance id each mints, at random on both paths */
    const minted = (html: string) => html.replace(/ (data-doop-)?id="[^"]+"/g, ' id="…"')
    expect(minted(one!.html)).toBe(minted(two!.html))
    expect(one!.html).toContain('Brand Sans')
    expect(one!.html).toMatch(/doop-use|data-doop-instance/)
    const rendered = await actor.renderedFrames(['one', 'two'])
    expect(minted(rendered.frames[0]!.html)).toBe(minted(rendered.frames[1]!.html))
  })

  it('refuses an edit that would save a component definition: the app saves a main', async () => {
    const { canvasId, actor } = await canvas()
    committed(
      await actor.run(
        {
          type: 'create-component',
          from: { kind: 'html', name: 'Badge', html: '<span class="badge">New</span>' },
          by: 'Ada',
          ids: { components: ['cbadge00002'], frames: ['mainframe2'], page: 'page-comp', seed: 'seed-2' },
        },
        { ...SETTINGS, pages: [PAGE, 'page-comp'], componentsPage: 'page-comp' },
        { requestId: 'component' },
      ),
    )
    const [main] = await actor.renderedFrames(['mainframe2']).then((read) => read.frames)
    expect(main?.html).toContain('data-doop-component')
    await actor.configure({ ...SETTINGS, pages: [PAGE, 'page-comp'] }, { version: 2 })
    const browser = await socket(canvasId)
    const before = await actor.index()
    const edited = await browser.edit('mainframe2', { html: main!.html.replace('New', 'Old') })
    expect(edited).toMatchObject({ type: 'error', code: 'definitions' })
    expect(await actor.index()).toEqual(before)
    browser.close()
  })
})

/** A socket on the canvas's actor, as a browser (or, read only, the server's follower) holds one. */
async function socket(canvasId: string, readOnly = false) {
  const { websocketUrl } = await actors.CanvasActor.prepareWebsocket({
    actorId: canvasId,
    metadata: { by: ADA, readOnly, accessVersion: await actors.CanvasActor.get(canvasId).accessVersion() },
  })
  const ws = new WebSocket(websocketUrl)
  const messages: Record<string, unknown>[] = []
  ws.on('message', (data) => messages.push(JSON.parse(socketText(data)) as Record<string, unknown>))
  ws.on('error', () => {})
  await new Promise<void>((resolve) => ws.once('open', () => resolve()))
  const send = (
    frameId: string,
    patch: Record<string, unknown>,
    ifUpdatedAt?: number,
    requestId: string = randomUUID(),
  ) => {
    ws.send(JSON.stringify({ type: 'edit', frameId, patch, requestId, ...(ifUpdatedAt ? { ifUpdatedAt } : {}) }))
    return requestId
  }
  const events = () =>
    messages
      .map((m) => (m.type === 'state_update' ? (m.changes as { committed?: FramesEvent | null }).committed : undefined))
      .filter((event): event is FramesEvent => !!event)
  return {
    async edit(
      frameId: string,
      patch: Record<string, unknown>,
      ifUpdatedAt?: number,
      id?: string,
    ): Promise<EditAnswer | EditError> {
      const requestId = send(frameId, patch, ifUpdatedAt, id)
      const seen = messages.length
      let answer: EditAnswer | EditError | undefined
      await until(() => {
        answer = messages
          .slice(seen)
          .find((m) => (m.type === 'edited' || m.type === 'error') && m.requestId === requestId) as unknown as
          | EditAnswer
          | EditError
        return !!answer
      })
      return answer!
    },
    async committed(match: (event: FramesEvent) => boolean): Promise<CommittedWrite> {
      let event: FramesEvent | undefined
      await until(() => {
        event = events().find(match)
        return !!event
      })
      return event as CommittedWrite
    },
    close: () => ws.close(),
  }
}
