import { expectText } from './support/expectText.ts'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Actor, Frame } from '../shared/types.ts'
import { activityOf, filedVersions } from './support/persistStandIn.ts'
import type { PageCopy } from '../server/canvas/canvasCopies.ts'

/* the component and token rows the server stores, kept to compare */
const rows = vi.hoisted(() => [] as { canvasId: string; row: string }[])
vi.mock('../server/db/persist.ts', async () =>
  (await import('./support/persistStandIn.ts')).persistStandIn({
    saveComponent: (canvasId, def) =>
      void rows.push({
        canvasId,
        row: `component ${def.name} @${def.rev} [${def.history.map((entry) => entry.rev).join(',')}]`,
      }),
    deleteComponent: (canvasId, id) => void rows.push({ canvasId, row: `component - ${id}` }),
    saveToken: (_rows, canvasId, token) =>
      void rows.push({ canvasId, row: `token ${token.name}=${String(token.value)}` }),
    deleteToken: (_rows, canvasId, name) => void rows.push({ canvasId, row: `token - ${name}` }),
  }),
)
/* an actor canvas's frames are in memory already: opening it reads nothing more */
vi.mock('../server/db/writes/actorFrameRows.ts', () => ({
  openActorFrames: async (_canvasId: string, known: { id: string }[]) => ({
    frames: [],
    held: known.map((frame) => frame.id),
    aligned: true,
  }),
}))
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))
/* a workspace is its id here, on a plan with a library */
vi.mock('../server/workspaces/workspaces.ts', async (original) => ({
  ...(await original<typeof import('../server/workspaces/workspaces.ts')>()),
  getWorkspace: (id: string) => ({ id, name: 'Team' }),
  mayPublishLibrary: async () => true,
}))

const { actors } = await import('../server/canvas/actor/actorClient.ts')
const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { setWorkspace } = await import('../server/canvas/canvasSharing.ts')
const { createComponentFromHtml, updateComponent } = await import('../server/canvas/frames/frameComponents.ts')
const { FrameVersionConflict, runCanvasWrite, settleIdleStreams, wireCanvasWrites, WRITE_COMMANDS } =
  await import('../server/canvas/canvasWrites.ts')
const { authorOf, hasSeen } = await import('../server/canvas/frames/contentVersion.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { publishToLibrary } = await import('../server/canvas/components/componentActions.ts')
const { seedFromMemory } = await import('./support/actorSeed.ts')
const { ActorCacheWriteError, noteAppliedBaseline } = await import('../server/canvas/actor/actorWriters.ts')
const { memoryStreams } = await import('../server/canvas/actions/playback.ts')
const { browserEditSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { isActorCanvas } = await import('../server/canvas/actor/actorFrames.ts')
const { runOperation } = await import('../server/canvas/workBudget.ts')
const { canvasPages } = await import('../shared/pages.ts')
const { execTool, newRunState } = await import('../server/agents/resident.ts')

/* The canvas write entry's actor host (server/canvas/actor/actorHost.ts, step 5a-2): the same command on two
   canvases holding the same frames, one written by the server (the local host) and one claimed
   for its actor (run there, committed, and fed back into memory by the one feeder). Both must
   answer the same, hold the same frames, and file the same versions, activity and room
   messages. Against the local actor runtime (`bun run test:actors`); skipped without one. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const doop: Actor = { name: 'Doop', kind: 'agent', color: '#000' }
const user = { id: 'u1', name: 'Ada' }

type Sent = { canvasId: string; type: string }
const sent: Sent[] = []

/** The write commands run on both kinds of canvas and compared: `both` notes the ones it is given, a
 *  test the ones the queue or the clock ran for it. The last test asks for every command there is. */
const compared = new Set<string>()

describe.skipIf(!ACTORS)('the actor host of an actor canvas', { timeout: 120_000 }, () => {
  const local = store.createCanvas('local host', 'ada')
  const claimed = store.createCanvas('actor host', 'ada')
  const pair: Record<'local' | 'actor', { canvasId: string; frames: Record<string, string> }> = {
    local: { canvasId: local.id, frames: {} },
    actor: { canvasId: claimed.id, frames: {} },
  }

  beforeAll(async () => {
    actions.wire(
      (canvasId: string, message: { type: string }) => void sent.push({ canvasId, type: message.type }),
      () => {},
    )
    /* the same two frames on each canvas, made locally before the actor canvas is claimed */
    for (const side of ['local', 'actor'] as const) {
      const { canvasId } = pair[side]
      for (const name of ['Screen', 'Other']) {
        const frame = actions.createFrame(
          canvasId,
          { name, html: `<main><h1>${name}</h1><p>Copy</p></main>`, x: 0, y: 0 },
          ada,
        )!
        pair[side].frames[name] = frame.id
      }
    }
    await seedFromMemory(claimed.id)
  })

  /** One command on both canvases, each in an operation of its own, as a request runs it. */
  async function both<T>(
    make: (side: 'local' | 'actor', ids: Record<string, string>) => Parameters<typeof runCanvasWrite>[1],
  ) {
    const out: Record<string, { result?: T; error?: unknown; versions: string[]; activity: string[]; sent: string[] }> =
      {}
    for (const side of ['local', 'actor'] as const) {
      const { canvasId, frames } = pair[side]
      const versionsBefore = filedVersions.length
      const activityBefore = activityOf(canvasId).length
      const sentBefore = sent.length
      let result: T | undefined
      let error: unknown
      const command = make(side, frames)
      compared.add(command.type)
      try {
        result = (await runOperation('test', canvasId, () => runCanvasWrite(canvasId, command))) as T
      } catch (caught) {
        error = caught
      }
      out[side] = {
        ...(result === undefined ? {} : { result }),
        ...(error === undefined ? {} : { error }),
        versions: filedVersions.slice(versionsBefore).map((version) => version.html),
        activity: activityOf(canvasId)
          .slice(0, activityOf(canvasId).length - activityBefore)
          .map((item) => item.message)
          .reverse(),
        sent: sent
          .slice(sentBefore)
          .filter((entry) => entry.canvasId === canvasId)
          .map((entry) => entry.type),
      }
    }
    return out as Record<'local' | 'actor', (typeof out)[string]>
  }

  /** A frame as both hosts should leave it: what differs by canvas or clock left out. */
  const shape = (frame: Frame | undefined) => {
    if (!frame) return frame
    const {
      id: _id,
      canvasId: _canvasId,
      createdAt: _c,
      updatedAt: _u,
      rendered: _r,
      pageId: _p,
      z: _z,
      ...rest
    } = frame
    const approval = rest.approval && { status: rest.approval.status, approvedBy: rest.approval.approvedBy }
    return { ...rest, ...(approval ? { approval } : {}) }
  }
  const frameOf = (side: 'local' | 'actor', name: string) => store.getFrame(pair[side].frames[name]!)

  it('writes a whole frame, edits it and renames it as the local host does, filing the same', async () => {
    const write = await both<Frame>((_side, ids) => ({
      type: 'write-frame',
      frameId: ids.Screen!,
      patch: { html: '<main><h1>Welcome</h1><p>New copy entirely</p></main>' },
      actor: ada,
      replace: true,
    }))
    expect(shape(write.actor.result)).toEqual(shape(write.local.result))
    expect(write.actor.versions).toEqual(write.local.versions)
    expect(write.actor.activity).toEqual(write.local.activity)
    expect(write.actor.sent).toEqual(write.local.sent)

    const edit = await both<{ ok: boolean; frame?: Frame }>((_side, ids) => ({
      type: 'edit-frame-html',
      frameId: ids.Screen!,
      find: 'Welcome',
      replace: 'Hello',
      actor: ada,
      inline: 'mcp',
    }))
    expect(edit.actor.result?.ok).toBe(true)
    expect(shape(edit.actor.result?.frame)).toEqual(shape(edit.local.result?.frame))
    expect(edit.actor.activity).toEqual(edit.local.activity)

    const notFound = await both((_side, ids) => ({
      type: 'edit-frame-html',
      frameId: ids.Screen!,
      find: 'Nowhere',
      replace: 'x',
      actor: ada,
      inline: 'mcp',
    }))
    expect(notFound.actor.result).toEqual(notFound.local.result)

    const rename = await both<{ ok: boolean; value?: Frame }>((_side, ids) => ({
      type: 'frame-meta',
      frameId: ids.Screen!,
      patch: { name: 'Home', x: 40 },
      actor: ada,
    }))
    expect(shape(rename.actor.result?.value)).toEqual(shape(rename.local.result?.value))
    expect(rename.actor.activity).toEqual(rename.local.activity)
    expect(rename.actor.sent).toEqual(rename.local.sent)
    expect(shape(frameOf('actor', 'Screen'))).toEqual(shape(frameOf('local', 'Screen')))
    /* and the actor holds what memory holds */
    const [held] = await actors.CanvasActor.get(claimed.id).frames([pair.actor.frames.Screen!])
    expect(held!.name).toBe('Home')
  })

  it('changes one element and undoes it as the local host does, unless it has changed since', async () => {
    const title = (text: string) => `<h1 data-doop-id="title1">${text}</h1>`
    const made = await both<Frame>(() => ({
      type: 'create-frame',
      input: { name: 'Typed', html: `<main>${title('Title')}<p>Copy</p></main>`, x: 4000, y: 0 },
      actor: ada,
    }))
    pair.local.frames.Typed = made.local.result!.id
    pair.actor.frames.Typed = made.actor.result!.id
    const change = (element: string, html: string, was?: string) =>
      both<{ ok: boolean; frame?: Frame }>((_side, ids) => ({
        type: 'edit-element',
        frameId: ids.Typed!,
        element,
        html,
        was,
        actor: ada,
      }))

    for (const [text, was] of [['Typed'], ['Title', title('Typed')]] as const) {
      const run = await change('title1', title(text), was)
      expect(run.actor.result?.frame?.html).toContain(`${title(text)}<p>Copy</p>`)
      expect(shape(run.actor.result?.frame)).toEqual(shape(run.local.result?.frame))
      expect(run.actor.versions).toEqual(run.local.versions)
      expect(run.actor.activity).toEqual(run.local.activity)
      expect(run.actor.sent).toEqual(run.local.sent)
    }

    const changed = await change('title1', title('Other'), title('Typed'))
    const gone = await change('title2', title('Other'))
    for (const [run, element] of [
      [changed, 'changed'],
      [gone, 'gone'],
    ] as const) {
      expect(run.actor).toEqual({ result: { ok: false, element }, versions: [], activity: [], sent: [] })
      expect(run.local).toEqual(run.actor)
    }
    const [held] = await actors.CanvasActor.get(claimed.id).frames([pair.actor.frames.Typed])
    expect(held!.html).toContain(title('Title'))
  })

  it('signs a frame off, withdraws the sign-off on a design change, and stamps an element id', async () => {
    const reviewed = await both<Frame>((_side, ids) => ({
      type: 'set-approval',
      frameId: ids.Other!,
      status: actions.frameStatusesFor(frameOf(_side, 'Other')!.canvasId).find((s) => s.category === 'review')!,
      user,
    }))
    expect(reviewed.actor.result?.approval?.category).toBe('review')
    expect(shape(reviewed.actor.result)).toEqual(shape(reviewed.local.result))
    const signed = await both<Frame>((_side, ids) => ({ type: 'set-approval', frameId: ids.Other!, ready: true, user }))
    expect(shape(signed.actor.result)).toEqual(shape(signed.local.result))
    expect(signed.actor.activity).toEqual(signed.local.activity)
    expect(frameOf('actor', 'Other')!.approval?.status).toBe('ready_for_dev')

    const changed = await both((_side, ids) => ({
      type: 'write-frame',
      frameId: ids.Other!,
      patch: { width: 900 },
      actor: ada,
    }))
    expect(changed.actor.error).toBeUndefined()
    expect(frameOf('actor', 'Other')!.approval?.status).toBe(frameOf('local', 'Other')!.approval?.status)

    const stamp = await both<{ id: string; frame: Frame }>((_side, ids) => ({
      type: 'stamp-element-id',
      frameId: ids.Other!,
      selector: 'body > main',
      by: 'Ada',
      elementId: 'stamp1',
    }))
    expect(stamp.actor.result?.id).toBe('stamp1')
    expect(stamp.actor.result?.frame.html).toBe(stamp.local.result?.frame.html)
    expect(stamp.actor.versions).toEqual(stamp.local.versions)
    expect(stamp.actor.activity).toEqual(stamp.local.activity)

    /* an agent signs off for the person it works for */
    const agentSigned = await both<{ ok: boolean; frame?: Frame }>((_side, ids) => ({
      type: 'agent-approval',
      frameId: ids.Other!,
      status: 'ready_for_dev',
      user,
      actor: doop,
    }))
    expect(agentSigned.actor.result?.ok).toBe(true)
    expect(shape(agentSigned.actor.result?.frame)).toEqual(shape(agentSigned.local.result?.frame))
    expect(agentSigned.actor.activity).toEqual(agentSigned.local.activity)
    expect(agentSigned.actor.sent).toEqual(agentSigned.local.sent)
  })

  it('gives a text somebody opens its id, and takes what they type, as the local host does', async () => {
    const typist: Actor = { ...ada, tab: 'adas-tab' }
    /** What the frame's versions were before a write, and who has seen all it holds since: who types, and an agent. */
    const noted = () => {
      const read = { local: frameOf('local', 'Other')!.updatedAt, actor: frameOf('actor', 'Other')!.updatedAt }
      const seen = (side: 'local' | 'actor') => {
        const frame = frameOf(side, 'Other')!
        return { typist: hasSeen(frame, read[side], authorOf(typist)), agent: hasSeen(frame, read[side]) }
      }
      return { read, seen: () => ({ local: seen('local'), actor: seen('actor') }) }
    }
    const { read, seen } = noted()
    const open = (since: number) =>
      both<{ id: string; frame: Frame }>((side, ids) => ({
        type: 'stamp-element-id',
        frameId: ids.Other!,
        selector: 'body > main > p',
        by: ada.name,
        typist,
        elementId: 'opened',
        ifUpdatedAt: read[side] + since,
      }))
    const stale = await open(-1)
    const opened = await open(0)
    for (const side of ['local', 'actor'] as const) {
      expect(stale[side].error).toBeInstanceOf(FrameVersionConflict)
      expect(opened[side].result?.id).toBe('opened')
      expect(opened[side].result?.frame.html).toContain('<p data-doop-id="opened">Copy</p>')
    }
    /* it changes nothing of the design */
    expect(seen()).toEqual({ local: { typist: true, agent: true }, actor: { typist: true, agent: true } })
    const filed = ({ versions, activity, sent }: Omit<typeof opened.local, 'result'>) => ({ versions, activity, sent })
    expect(filed(opened.actor)).toEqual(filed(opened.local))

    const before = noted()
    const typed = await both<{ ok: boolean; frame?: Frame }>((_side, ids) => ({
      type: 'edit-element',
      frameId: ids.Other!,
      element: 'opened',
      html: '<p data-doop-id="opened">Typed</p>',
      actor: typist,
    }))
    expect(shape(typed.actor.result?.frame)).toEqual(shape(typed.local.result?.frame))
    expect(filed(typed.actor)).toEqual(filed(typed.local))
    expect(before.seen()).toEqual({ local: { typist: true, agent: false }, actor: { typist: true, agent: false } })
  })

  it('creates, restacks, moves and deletes frames as the local host does', async () => {
    const made = await both<Frame>(() => ({
      type: 'create-frame',
      input: { name: 'Made', html: '<main><p>made</p></main>', x: 2000, y: 0 },
      actor: ada,
    }))
    expect(shape(made.actor.result)).toEqual(shape(made.local.result))
    expect(made.actor.activity).toEqual(made.local.activity)
    expect(made.actor.sent).toEqual(made.local.sent)
    pair.local.frames.Made = made.local.result!.id
    pair.actor.frames.Made = made.actor.result!.id

    const page = (side: 'local' | 'actor') => canvasPages(store.getCanvas(pair[side].canvasId)!)[0]!.id
    expect(frameOf('actor', 'Made')!.pageId).toBe(page('actor'))
    const restacked = await both<Frame[]>((_side, ids) => ({
      type: 'restack-frames',
      frames: [{ id: ids.Made!, z: -10 }],
      actor: ada,
    }))
    expect(restacked.actor.result?.map(shape)).toEqual(restacked.local.result?.map(shape))

    const sections = [{ id: 'pay', name: 'Pay', x: 1500, y: -80, width: 1200, height: 1200 }]
    const moved = await both<Frame[]>((side, ids) => ({
      type: 'move-frames',
      sections,
      pageId: page(side),
      frames: [{ id: ids.Made!, before: { x: 2000, y: 0 }, after: { x: 1600, y: -30 } }],
      actor: ada,
    }))
    expect(moved.actor.result).toMatchObject([{ x: 1600, y: -30 }])
    expect(moved.actor.result?.map(shape)).toEqual(moved.local.result?.map(shape))
    expect(moved.actor.sent).toEqual(moved.local.sent)
    const stale = await both<Frame[]>((side, ids) => ({
      type: 'move-frames',
      sections: [],
      pageId: page(side),
      frames: [{ id: ids.Made!, before: { x: 2000, y: 0 }, after: { x: 1700, y: 0 } }],
      actor: ada,
    }))
    expect(stale.local.result).toBeUndefined()
    expect(stale.actor.result).toBeUndefined()
    expect(stale.actor.error).toBeUndefined()
    expect(stale.actor.sent).toEqual([])
    expect(canvasPages(store.getCanvas(pair.actor.canvasId)!)[0]!.sections).toEqual(sections)
    const actor = actors.CanvasActor.get(pair.actor.canvasId)
    const pageId = page('actor')
    const recovery = await actor.index([{ pageId, revision: 0 }])
    expect(recovery.moves).toEqual([
      { pageId, revision: recovery.revision, requestId: expect.any(String), sections: JSON.stringify(sections) },
    ])
    expect((await actor.index([{ pageId, revision: recovery.revision }])).moves).toBeUndefined()
    expect((await actor.index()).moves).toBeUndefined()

    const deleted = await both<Frame>((_side, ids) => ({ type: 'delete-frame', frameId: ids.Made!, actor: ada }))
    expect(shape(deleted.actor.result)).toEqual(shape(deleted.local.result))
    expect(deleted.actor.activity).toEqual(deleted.local.activity)
    expect(store.getFrame(pair.actor.frames.Made)).toBeUndefined()
    expect(await actors.CanvasActor.get(claimed.id).frames([pair.actor.frames.Made])).toEqual([])
  })

  it('takes the Doop Agent back to an earlier version as the local host does', async () => {
    const made = await both<Frame>(() => ({
      type: 'create-frame',
      input: { name: 'Versioned', html: '<main><h1>Before</h1><p>by hand</p></main>', x: 3000, y: 0 },
      actor: ada,
    }))
    pair.local.frames.Versioned = made.local.result!.id
    pair.actor.frames.Versioned = made.actor.result!.id
    const call = (name: string, input: unknown) => ({ type: 'tool_use' as const, id: 't1', name, input })
    const answers: Partial<Record<'local' | 'actor', string>> = {}
    for (const side of ['local', 'actor'] as const) {
      const { canvasId, frames } = pair[side]
      const frameId = frames.Versioned!
      const redesign = await execTool(
        call('set_frame_html', {
          frame_id: frameId,
          html: '<!doctype html><html><body><section><h2>After</h2><p>the agent’s redesign</p></section></body></html>',
          version: String(frameOf(side, 'Versioned')!.updatedAt),
        }),
        canvasId,
        doop,
        newRunState(),
      )
      expect(redesign.is_error).toBeUndefined()
      const listed = await execTool(call('list_frame_versions', { frame_id: frameId }), canvasId, doop, newRunState())
      const [before] = (JSON.parse(expectText(listed.content)) as { versions: { id: string; savedBy: string }[] })
        .versions
      expect(before!.savedBy).toBe('Ada')
      const restored = await execTool(
        call('restore_frame_version', { frame_id: frameId, version_id: before!.id }),
        canvasId,
        doop,
        newRunState(),
      )
      expect(restored.is_error).toBeUndefined()
      answers[side] = expectText(restored.content).replaceAll(frameId, 'F').replaceAll(before!.id, 'V')
    }
    expect(answers.actor).toBe(answers.local)
    expect(frameOf('actor', 'Versioned')!.html).toContain('<h1>Before</h1>')
    expect(shape(frameOf('actor', 'Versioned'))).toEqual(shape(frameOf('local', 'Versioned')))
    /* the actor holds what it wrote: the restore went through it, not around it */
    const [held] = await actors.CanvasActor.get(claimed.id).frames([pair.actor.frames.Versioned])
    expect(held!.html).toContain('<h1>Before</h1>')
    /* and the redesign the restore replaced is on file on both, so it can be undone */
    for (const side of ['local', 'actor'] as const)
      expect(
        filedVersions.filter((v) => v.frameId === pair[side].frames.Versioned).map((v) => v.html.includes('After')),
      ).toEqual([false, true])
  })

  it('lets nothing but the feeder write the cache', async () => {
    await expect(
      runOperation('test', claimed.id, async () =>
        store.updateFrame(pair.actor.frames.Screen!, { name: 'Sneaky' }, 'Ada'),
      ),
    ).rejects.toBeInstanceOf(ActorCacheWriteError)
    expect(frameOf('actor', 'Screen')!.name).toBe('Home')
    /* the unclaimed canvas is written by the server, as always */
    expect(isActorCanvas(local.id)).toBe(false)
    await runOperation('test', local.id, async () =>
      store.updateFrame(pair.local.frames.Screen!, { name: 'Fine' }, 'Ada'),
    )
    expect(frameOf('local', 'Screen')!.name).toBe('Fine')
  })
})

/* Every command family of the entry on two canvases of one workspace, one written by the server
   and one claimed for its actor (server/canvas/actor/actorHostCommands.ts): the same answers (ids made the
   same by the ids the commands carry, frame ids and clocks set aside), frames, definitions,
   tokens and themes, rows, versions, activity and room messages. */
describe.skipIf(!ACTORS)('every command family on the actor host', { timeout: 240_000 }, () => {
  const WORKSPACE = 'ws-host'
  const OWNER = 'owner-host'
  type Side = 'local' | 'actor'
  const sides: Side[] = ['local', 'actor']
  const local = store.createCanvas('local families', OWNER)
  const claimed = store.createCanvas('actor families', OWNER)
  const library = store.createCanvas('Design system', OWNER)
  const pair: Record<Side, { canvasId: string; frames: Record<string, string> }> = {
    local: { canvasId: local.id, frames: {} },
    actor: { canvasId: claimed.id, frames: {} },
  }
  const page = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

  beforeAll(async () => {
    actions.wire(
      (canvasId: string, message: { type: string }) => void sent.push({ canvasId, type: message.type }),
      () => {},
    )
    wireCanvasWrites()
    for (const id of [local.id, claimed.id, library.id]) await setWorkspace(id, WORKSPACE)
    /* what the library publishes: a button naming one of its tokens */
    actions.createTokens(library.id, [{ name: 'space', type: 'spacing', value: '12px' }], ada)
    await createComponentFromHtml(
      library.id,
      { name: 'LibButton', html: '<button class="lib-btn">Go</button>', css: '.lib-btn { padding: var(--space) }' },
      ada,
    )
    await createComponentFromHtml(
      library.id,
      { name: 'LibCard', html: '<article class="lib-card">Card</article>' },
      ada,
    )
    await publishToLibrary(library.id, undefined, ada, OWNER)
    for (const side of sides) {
      const { canvasId } = pair[side]
      for (const name of ['Screen', 'Other']) {
        const frame = actions.createFrame(
          canvasId,
          { name, html: page(`<main><h1>${name}</h1><p style="color: var(--brand)">Copy</p></main>`), x: 0, y: 0 },
          ada,
        )!
        pair[side].frames[name] = frame.id
      }
    }
    await propagation.whenIdle()
    await seedFromMemory(claimed.id)
  })

  /** Keys that differ by clock or by who minted them, set aside. */
  const CLOCKS = new Set([
    'updatedAt',
    'createdAt',
    'rendered',
    'approvedAt',
    'approvedFrameUpdatedAt',
    'savedAt',
    'lastActivity',
    'deletedAt',
    'z',
    'canvasId',
    'pageId',
    /* a library pull's report names the canvas it pulled into */
    'canvas_id',
    'canvas_name',
  ])
  /** A value as both hosts should leave it: frame and component ids by name, the element ids
   *  and part keys a write minted itself set aside (a command the caller gave no seed draws
   *  them at random on either host), and clocks. No approval is null or not there: a copied
   *  frame's is null from the local host and left out by the actor. */
  function norm(side: Side, value: unknown): unknown {
    if (value === undefined) return undefined
    let text = JSON.stringify(value, (key, inner: unknown) =>
      CLOCKS.has(key) || (key === 'approval' && inner === null) ? undefined : inner,
    )
    /* a canvas's first page is named after it */
    text = text.replaceAll(pair[side].canvasId, '<canvas>')
    for (const [name, id] of Object.entries(pair[side].frames)) text = text.replaceAll(id, `<${name}>`)
    for (const def of store.getComponents(pair[side].canvasId))
      if (!def.id.startsWith('cmp-')) text = text.replaceAll(def.id, `<${def.name}>`)
    text = text.replace(/(data-doop-(?:id|part))=\\"[^"\\]*\\"/g, '$1=\\"\\"')
    return JSON.parse(text)
  }

  type Run<T> = { result?: T; error?: unknown; versions: string[]; activity: string[]; sent: string[]; rows: string[] }

  /** One command on both canvases, each in an operation of its own, then the queue drained. */
  async function both<T>(
    make: (side: Side, ids: Record<string, string>) => Parameters<typeof runCanvasWrite>[1],
  ): Promise<Record<Side, Run<T>>> {
    const out = {} as Record<Side, Run<T>>
    for (const side of sides) {
      const { canvasId, frames } = pair[side]
      const before = { versions: filedVersions.length, activity: activityOf(canvasId).length, sent: sent.length }
      const rowsBefore = rows.length
      let result: T | undefined
      let error: unknown
      const command = make(side, frames)
      compared.add(command.type)
      try {
        result = (await runOperation('test', canvasId, () => runCanvasWrite(canvasId, command))) as T
      } catch (caught) {
        error = caught
      }
      /* what follows a commit: the queue, a carry of tokens */
      await propagation.whenIdle()
      await new Promise((resolve) => setTimeout(resolve, 20))
      await propagation.whenIdle()
      out[side] = filed(side, before, rowsBefore, result, error)
    }
    return out
  }

  function filed<T>(
    side: Side,
    before: { versions: number; activity: number; sent: number },
    rowsBefore: number,
    result: T | undefined,
    error: unknown,
  ): Run<T> {
    const { canvasId } = pair[side]
    const activity = activityOf(canvasId)
    return {
      ...(result === undefined ? {} : { result }),
      ...(error === undefined ? {} : { error }),
      versions: filedVersions
        .slice(before.versions)
        .filter((version) => version.canvasId === canvasId)
        .map((version) => version.html),
      activity: activity
        .slice(0, activity.length - before.activity)
        .map((item) => item.message)
        .reverse(),
      sent: sent
        .slice(before.sent)
        .filter((entry) => entry.canvasId === canvasId)
        .map((entry) => entry.type),
      rows: rows
        .slice(rowsBefore)
        .filter((entry) => entry.canvasId === canvasId)
        .map((entry) => entry.row),
    }
  }

  /** The two runs alike: answer, versions, activity, room messages, rows (each row once: the
   *  local host may file one twice in a write). `localOnly`: lines only the local host says,
   *  an artefact of how it makes something in two writes where the actor makes it in one. */
  function alike<T>(
    runs: Record<Side, Run<T>>,
    localOnly: { lines: string[]; sent: string[] } = { lines: [], sent: [] },
  ) {
    expect(runs.local.error).toBeUndefined()
    expect(runs.actor.error).toBeUndefined()
    expect(norm('actor', runs.actor.result)).toEqual(norm('local', runs.local.result))
    expect(norm('actor', runs.actor.versions)).toEqual(norm('local', runs.local.versions))
    expect(runs.actor.activity).toEqual(runs.local.activity.filter((line) => !localOnly.lines.includes(line)))
    expect(runs.actor.sent).toEqual(withoutOnce(runs.local.sent, localOnly.sent))
    expect(new Set(runs.actor.rows)).toEqual(new Set(runs.local.rows))
  }

  /** A list without the first run of these, in order. */
  function withoutOnce(list: string[], run: string[]): string[] {
    if (!run.length) return list
    const at = list.findIndex((_, start) => run.every((item, offset) => list[start + offset] === item))
    return at === -1 ? list : [...list.slice(0, at), ...list.slice(at + run.length)]
  }

  /** Both canvases hold the same: frames, definitions, tokens and themes; and the actor holds
   *  what memory holds of the claimed one. */
  async function same() {
    const state = (side: Side) => {
      const canvas = store.getCanvas(pair[side].canvasId)!
      return norm(side, {
        frames: canvas.frames
          .map((frame) => ({ ...frame, html: frame.html }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        components: store.getComponents(canvas.id),
        tokens: store.getTokens(canvas.id),
        themes: store.getTokenThemes(canvas.id),
      })
    }
    expect(state('actor')).toEqual(state('local'))
    const actor = actors.CanvasActor.get(claimed.id)
    const canvas = store.getCanvas(claimed.id)!
    const read = await actor.renderedFrames(canvas.frames.map((frame) => frame.id))
    const held = new Map(read.frames.map((frame) => [frame.id, frame]))
    for (const frame of canvas.frames) {
      expect(held.get(frame.id)?.html, frame.name).toBe(frame.html)
      expect(held.get(frame.id)?.updatedAt, frame.name).toBe(frame.updatedAt)
    }
    const content = await actor.content()
    expect(content.tokens.map((row) => row.token)).toEqual(
      store.getTokens(claimed.id).map((token) => JSON.parse(JSON.stringify(token)) as unknown),
    )
    expect(content.components.map((entry) => `${entry.id}@${entry.rev}`).sort()).toEqual(
      store
        .getComponents(claimed.id)
        .map((def) => `${def.id}@${def.rev}`)
        .sort(),
    )
  }

  const ids = (side: Side, name: string, count = 1) => ({
    components: Array.from({ length: count }, (_, at) => `cmp-${name}-${at}`),
    frames: Array.from({ length: count }, (_, at) => `${side}-${name}-${at}`),
    page: 'page-components',
    seed: `seed-${name}`,
  })
  /** The frames a component command made: known by name from here on. */
  const known = (name: string, count = 1) => {
    for (const side of sides)
      for (let at = 0; at < count; at++) pair[side].frames[`${name}:${at}`] = `${side}-${name}-${at}`
  }

  it('creates, changes, renames and deletes tokens, and themes, rewriting the frames that name them', async () => {
    alike(
      await both(() => ({
        type: 'create-tokens',
        tokens: [
          { name: 'brand', type: 'color', value: '#ff0000' },
          { name: 'bad', type: 'nope', value: 1 },
        ],
        actor: ada,
      })),
    )
    alike(await both(() => ({ type: 'set-tokens', edits: [{ name: 'brand', value: '#00ff00' }], actor: ada })))
    /* a rename rewrites the frames naming it, as an annotation */
    const renamed = await both<{ tokens: unknown[] }>(() => ({
      type: 'set-tokens',
      edits: [{ name: 'brand', newName: 'primary' }],
      actor: ada,
    }))
    alike(renamed)
    expect(store.getFrame(pair.actor.frames.Screen!)!.html).toContain('var(--primary)')
    alike(await both(() => ({ type: 'set-token-themes', themes: ['dark'], actor: ada })))
    alike(
      await both(() => ({
        type: 'set-tokens',
        edits: [{ name: 'primary', themes: { dark: '#000000' } }],
        actor: ada,
      })),
    )
    alike(
      await both(() => ({
        type: 'set-token-themes',
        themes: ['night'],
        renames: [{ from: 'dark', to: 'night' }],
        actor: ada,
      })),
    )
    /* a theme list refused: the same error, nothing written */
    const refused = await both(() => ({ type: 'set-token-themes', themes: 'nope', actor: ada }))
    expect(String(refused.actor.error)).toBe(String(refused.local.error))
    await same()
  })

  it('makes, changes, deletes and brings back components and their instances, propagating and detaching', async () => {
    known('Badge')
    alike(
      await both((side) => ({
        type: 'create-component',
        from: { kind: 'html', name: 'Badge', html: '<span class="badge">New</span>', css: '.badge { color: red }' },
        actor: ada,
        view: true,
        ids: ids(side, 'Badge'),
      })),
      /* the local host makes the main, then marks it up in a second write */
      { lines: ['updated the design of “Badge”'], sent: ['frame:updated', 'activity'] },
    )
    expect(canvasPages(store.getCanvas(claimed.id)!).map((entry) => entry.name)).toEqual(
      canvasPages(store.getCanvas(local.id)!).map((entry) => entry.name),
    )
    for (const frame of ['Screen', 'Other'])
      alike(
        await both((side, frames) => ({
          type: 'insert-instance',
          input: { frameId: frames[frame]!, component: 'Badge', target: 'main', position: 'append' },
          actor: ada,
          ids: ids(side, `use-${frame}`),
        })),
      )
    /* a change to the main reaches every instance: rendered again in memory */
    alike(
      await both((side) => ({
        type: 'update-component',
        component: 'Badge',
        input: { find: 'New', replace: 'Fresh' },
        actor: ada,
        view: true,
        ids: ids(side, 'Badge-update'),
      })),
    )
    expect(store.getFrame(pair.actor.frames.Other!)!.html).toContain('Fresh')
    /* by the queue, a turn for each frame */
    compared.add('propagate-frame')
    /* a queue turn on the claimed canvas renders memory alone: nothing is sent to its actor */
    const actor = actors.CanvasActor.get(claimed.id)
    const revision = (await actor.index()).revision
    const turn = await runOperation('turn', claimed.id, () =>
      runCanvasWrite(claimed.id, {
        type: 'propagate-frame',
        frameId: pair.actor.frames.Other!,
        componentIds: ['cmp-Badge-0'],
        actor: ada,
      }),
    )
    expect(turn).toEqual({})
    expect((await actor.index()).revision).toBe(revision)
    await same()
    /* a token rename gives the definition naming it a revision, and its instances follow, alike */
    alike(
      await both((side) => ({
        type: 'update-component',
        component: 'Badge',
        input: { css: '.badge { color: var(--primary) }' },
        actor: ada,
        view: true,
        ids: ids(side, 'Badge-tone'),
      })),
    )
    alike(await both(() => ({ type: 'set-tokens', edits: [{ name: 'primary', newName: 'tone' }], actor: ada })))
    expect(store.getComponents(claimed.id).find((def) => def.name === 'Badge')!.css).toContain('var(--tone)')
    expect(store.getFrame(pair.actor.frames.Other!)!.html).not.toContain('data-doop-overrides')
    await same()
    alike(await both(() => ({ type: 'set-tokens', edits: [{ name: 'tone', newName: 'primary' }], actor: ada })))

    const instance = (side: Side) =>
      /data-doop-instance="cmp-Badge-0"[^>]*data-doop-id="([^"]+)"|data-doop-id="([^"]+)"[^>]*data-doop-instance="cmp-Badge-0"/.exec(
        store.getFrame(pair[side].frames.Screen!)!.html,
      )
    const change = (override: boolean) =>
      both((side, frames) => {
        const found = instance(side)!
        return {
          type: 'change-instances',
          frameId: frames.Screen!,
          changes: [{ instanceId: (found[1] ?? found[2])!, ...(override ? { overrides: {} } : { reset: true }) }],
          actor: ada,
          view: true,
          ids: ids(side, 'change'),
        }
      })
    /* a raw part override is refused on every host alike: the same error, nothing written */
    const refusedOverride = await change(true)
    expect(refusedOverride.local.error).toBeDefined()
    expect(String(refusedOverride.actor.error)).toBe(String(refusedOverride.local.error))
    expect(refusedOverride.actor.versions).toEqual([])
    expect(refusedOverride.local.versions).toEqual([])
    alike(await change(false))

    known('Chip', 2)
    alike(
      await both((side) => ({
        type: 'create-components',
        entries: [
          { name: 'Chip', html: '<span class="chip">Chip</span>' },
          { name: 'Chip', html: '<span>Again</span>' },
        ],
        actor: ada,
        view: true,
        ids: ids(side, 'Chip', 2),
      })),
      { lines: ['updated the design of “Chip”'], sent: ['frame:updated', 'activity'] },
    )
    const rev = store.getComponents(local.id).find((def) => def.name === 'Badge')!.history[0]!.rev
    alike(
      await both((side) => ({
        type: 'restore-component-version',
        component: 'Badge',
        rev,
        actor: ada,
        view: true,
        ids: ids(side, 'Badge-back'),
      })),
    )
    alike(await both((side) => ({ type: 'delete-component', component: 'Badge', actor: ada, ids: ids(side, 'del') })))
    alike(
      await both((side) => ({
        type: 'restore-component',
        component: 'Badge',
        actor: ada,
        view: true,
        ids: ids(side, 'restore'),
      })),
    )
    /* an instance with no id, and two sharing one: a detach cuts them loose all the same */
    for (const side of sides) {
      const { canvasId, frames } = pair[side]
      for (const name of ['Screen', 'Other']) {
        const html = store.getFrame(frames[name]!)!.html
        const use = /<span class="badge"[^>]*data-doop-instance="cmp-Badge-0"[^>]*>[^<]*<\/span>/.exec(html)![0]
        const edited =
          name === 'Other'
            ? html.replace(use, use.replace(/ data-doop-id="[^"]*"/, ''))
            : html.replace(use, `${use}${use}`)
        await runOperation('test', canvasId, () =>
          runCanvasWrite(canvasId, {
            type: 'write-frame',
            frameId: frames[name]!,
            patch: { html: edited },
            actor: ada,
          }),
        )
      }
    }
    await propagation.whenIdle()
    /* every instance cut loose, a frame per turn: on the claimed canvas, by its actor */
    alike(await both(() => ({ type: 'detach-instances', component: 'Badge', actor: ada, frames: true })))
    for (const side of sides)
      for (const name of ['Screen', 'Other'])
        expect(store.getFrame(pair[side].frames[name]!)!.html).not.toContain('data-doop-instance="cmp-Badge-0"')
    compared.add('detach-frame')
    await same()
  })

  it('takes components up from the workspace library, and pulls and syncs what it publishes', async () => {
    /* a write naming a library component: the actor needs it, the server attaches it */
    alike(
      await both((_side, frames) => ({
        type: 'edit-frame-html',
        frameId: frames.Other!,
        find: '<h1>Other</h1>',
        replace: '<h1>Other</h1><doop-use component="LibButton"></doop-use>',
        actor: ada,
        inline: 'mcp',
      })),
    )
    expect(store.getComponents(claimed.id).some((def) => def.name === 'LibButton')).toBe(true)
    expect(store.getTokens(claimed.id).some((token) => token.name === '--space')).toBe(true)
    alike(
      await both((side) => ({
        type: 'import-component',
        from: library.id,
        component: 'LibCard',
        actor: ada,
        view: true,
        ids: ids(side, 'import'),
      })),
    )
    /* the library moves on */
    await updateComponent(library.id, 'LibCard', { find: 'Card', replace: 'Card two' }, ada)
    await publishToLibrary(library.id, undefined, ada, OWNER)
    alike(
      await both(() => ({
        type: 'sync-component',
        component: 'LibCard',
        readable: [],
        actor: ada,
        view: true,
      })),
    )
    await updateComponent(library.id, 'LibCard', { find: 'Card two', replace: 'Card three' }, ada)
    await publishToLibrary(library.id, undefined, ada, OWNER)
    alike(await both(() => ({ type: 'pull-library', library: library.id, actor: ada })))
    await updateComponent(library.id, 'LibButton', { find: 'Go', replace: 'Go on' }, ada)
    await publishToLibrary(library.id, undefined, ada, OWNER)
    alike(await both(() => ({ type: 'sync-library-updates', readable: [], actor: ada, view: true })))
    alike(
      await both((side) => ({
        type: 'carry-library-tokens',
        components: store.getComponents(pair[side].canvasId).map((def) => def.id),
        actor: ada,
      })),
    )
    await same()
  })

  it('streams a frame to its end, settles an idle stream, and files each step as the server does', async () => {
    const chunks = [
      '<!doctype html><html><head></head><body><main><h1>Live',
      '</h1><p>Streamed</p>',
      '</main></body></html>',
    ]
    for (const [at, chunk] of chunks.entries())
      alike(
        await both((_side, frames) => ({
          type: 'append-frame-html',
          frameId: frames.Other!,
          chunk,
          actor: doop,
          ...(at === 0 ? { start: true } : {}),
          ...(at === chunks.length - 1 ? { done: true } : {}),
          inline: 'mcp',
        })),
      )
    expect(actions.isFrameMidStream(pair.actor.frames.Other!)).toBe(false)
    /* a stream nobody ends: settled on the clock, through the entry */
    alike(
      await both((_side, frames) => ({
        type: 'append-frame-html',
        frameId: frames.Other!,
        chunk: '<!doctype html><html><head></head><body><main><h1>Left open',
        actor: doop,
        start: true,
        inline: 'mcp',
      })),
    )
    expect(actions.isFrameMidStream(pair.actor.frames.Other!)).toBe(true)
    const before = { versions: filedVersions.length, sent: sent.length }
    const activity = Object.fromEntries(sides.map((side) => [side, activityOf(pair[side].canvasId).length]))
    const rowsBefore = rows.length
    await settleIdleStreams(Date.now() + 60_000)
    const settled = Object.fromEntries(
      sides.map((side) => [
        side,
        filed(side, { ...before, activity: activity[side]! }, rowsBefore, undefined, undefined),
      ]),
    ) as Record<Side, Run<unknown>>
    alike(settled)
    compared.add('settle-stream')
    expect(actions.isFrameMidStream(pair.actor.frames.Other!)).toBe(false)
    expect(store.getFrame(pair.actor.frames.Other!)!.html).toBe(store.getFrame(pair.local.frames.Other!)!.html)
    await same()
  })

  it('closes a stream whose settling failed, and leaves one that went on alone', async () => {
    alike(
      await both((_side, frames) => ({
        type: 'append-frame-html',
        frameId: frames.Other!,
        chunk: '<!doctype html><html><head></head><body><main><h1>Cut off',
        actor: doop,
        start: true,
        inline: 'mcp',
      })),
    )
    const lastActivity = (side: Side) =>
      actions.idleStreams(Date.now() + 60_000).find((stream) => stream.frameId === pair[side].frames.Other)!
        .lastActivity
    const close = (since: number) =>
      both((side, frames) => ({
        type: 'close-stream',
        frameId: frames.Other!,
        lastActivity: lastActivity(side) + since,
      }))
    const wentOn = await close(-1)
    alike(wentOn)
    expect(wentOn.actor.result).toBe(false)
    expect(actions.isFrameMidStream(pair.actor.frames.Other!)).toBe(true)
    const closed = await close(0)
    alike(closed)
    expect(closed.actor.result).toBe(true)
    expect(actions.isFrameMidStream(pair.actor.frames.Other!)).toBe(false)
    await same()
  })

  /** A minute goes by without a chunk for the stream open into a frame, and the actor canvas's server restarts: its
   *  actor still holds the stream, and nothing here knows of it. */
  async function abandon(name: string) {
    const lastActivity = Date.now() - 60_000
    const left = (side: Side) => memoryStreams.stream(pair[side].frames[name]!)!
    memoryStreams.keepStream(pair.local.frames[name]!, { ...left('local'), lastActivity })
    const frameId = pair.actor.frames[name]!
    /* the actor's row keeps the design the stream replaced, which the server does not hold */
    const { base: _base, ...record } = left('actor')
    memoryStreams.dropStream(frameId)
    /* the close of some other stream closes nothing, and keeps the one it is handed */
    const kept = await actors.CanvasActor.get(claimed.id).run(
      { type: 'close-stream', frameId, lastActivity: 0, stream: { ...record, lastActivity } },
      browserEditSettingsFor(store.getCanvas(claimed.id)!),
      { requestId: `abandoned-${lastActivity}` },
    )
    noteAppliedBaseline(claimed.id, kept.revision)
  }

  it('refuses another agent’s write while a stream is live, and settles an abandoned one for it', async () => {
    const codex: Actor = { name: 'Codex', kind: 'agent', color: '#111' }
    const edit = (_side: Side, frames: Record<string, string>) =>
      ({
        type: 'edit-frame-html',
        frameId: frames.Other!,
        find: 'Title',
        replace: 'Edited',
        actor: codex,
        inline: 'mcp',
      }) as const
    const place = (side: Side, frames: Record<string, string>) =>
      ({
        type: 'insert-instance',
        input: { frameId: frames.Other!, component: 'LibCard' },
        actor: codex,
        ids: ids(side, 'abandoned'),
      }) as const
    for (const write of [edit, place]) {
      /* the last chunk leaves a component tag open, which is not for the other agent to close */
      alike(
        await both((_side, frames) => ({
          type: 'append-frame-html',
          frameId: frames.Other!,
          chunk: `<!doctype html><html><head></head><body><h1>Title</h1><doop-use component="LibCard"><p>Rest</p>`,
          actor: doop,
          start: true,
          inline: 'mcp',
        })),
      )
      const refused = await both(write)
      for (const side of sides) expect(String(refused[side].error)).toMatch(/Doop is streaming this frame/)
      await abandon('Other')
      alike(await both(write))
      const { streaming } = await actors.CanvasActor.get(claimed.id).frameStreams([pair.actor.frames.Other!])
      expect(streaming).toEqual([])
      for (const side of sides) expect(actions.isFrameMidStream(pair[side].frames.Other!)).toBe(false)
      expect(store.getFrame(pair.actor.frames.Other!)!.html).toMatch(/class="lib-card".*<p>Rest<\/p>/s)
    }
    await same()
  })

  it('puts another agent’s design in an abandoned stream’s place at the version it was made for', async () => {
    const codex: Actor = { name: 'Codex', kind: 'agent', color: '#111' }
    alike(
      await both((_side, frames) => ({
        type: 'append-frame-html',
        frameId: frames.Other!,
        chunk: '<!doctype html><html><head></head><body><h1>Title</h1><doop-use component="LibCard"><p>Rest</p>',
        actor: doop,
        start: true,
        inline: 'mcp',
      })),
    )
    await abandon('Other')
    const placed = await both<Frame>((_side, frames) => ({
      type: 'write-frame',
      frameId: frames.Other!,
      patch: { html: page('<main><h1>Mine</h1></main>') },
      ifUpdatedAt: store.getFrame(frames.Other!)!.updatedAt,
      replace: true,
      actor: codex,
      inline: 'mcp',
    }))
    /* the local canvas's server did not restart: it knows of the stream, and says that it is over */
    alike(placed, { lines: [], sent: ['task', 'frame:streaming'] })
    expect(placed.actor.result!.html).toContain('<h1>Mine</h1>')
    const { streaming } = await actors.CanvasActor.get(claimed.id).frameStreams([pair.actor.frames.Other!])
    expect(streaming).toEqual([])
    for (const side of sides) expect(actions.isFrameMidStream(pair[side].frames.Other!)).toBe(false)
    await same()
  })

  it('copies a page, its links pointing at the copies', async () => {
    alike(
      await both((_side, frames) => ({
        type: 'write-frame',
        frameId: frames.Screen!,
        patch: { html: page(`<main><a data-doop-action="navigate:${frames.Other!}">Next</a></main>`) },
        actor: ada,
        replace: true,
      })),
    )
    const copies = await both<PageCopy>((_side, frames) => ({
      type: 'copy-page',
      pageId: store.getFrame(frames.Screen!)!.pageId!,
      actor: ada,
    }))
    for (const side of sides) {
      const { page: copy, frames } = copies[side].result!
      pair[side].frames['Page copy'] = copy.id
      for (const frame of frames) pair[side].frames[`${frame.name} copy`] = frame.id
      expect(frames.find((frame) => frame.name === 'Screen')!.html).toContain(
        `navigate:${pair[side].frames['Other copy']}`,
      )
    }
    /* an actor's copies follow from its commit, after the page and its activity line (`adoptCopiedPage`) */
    for (const side of sides) copies[side].sent.sort()
    alike(copies)
    await same()
  })

  it('restores a frame to an earlier version, and stamps several element ids at once', async () => {
    alike(
      await both((_side, frames) => ({
        type: 'write-frame',
        frameId: frames.Screen!,
        patch: { html: page('<main><h1>Replaced</h1></main>') },
        actor: ada,
        replace: true,
      })),
    )
    const restored = await both<{ frame: Frame; replaced: object }>((side, frames) => ({
      type: 'restore-version',
      frameId: frames.Screen!,
      versionId: filedVersions.find(
        (version) => version.frameId === frames.Screen && version.canvasId === pair[side].canvasId,
      )!.id,
      actor: ada,
    }))
    alike(restored)
    alike(
      await both((_side, frames) => ({
        type: 'stamp-element-ids',
        frameId: frames.Screen!,
        selectors: ['body > main', 'body > main > h1', 'body > nothing'],
        ids: ['stmp01', 'stmp02', 'stmp03'],
      })),
    )
    await same()
  })
})

it.skipIf(!ACTORS)('has run every write command on both kinds of canvas', () => {
  expect(WRITE_COMMANDS.filter((type) => !compared.has(type))).toEqual([])
})
