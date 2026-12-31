import { activityOf } from './support/persistStandIn.ts'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { Actor } from '../shared/types.ts'
import { sectionAction } from '../shared/prototype.ts'

/* persist mocked: the copies here are either in memory (a canvas the server keeps itself) or
   committed by the actor, so the page copy has nothing to store */
vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/db/writes/actorFrameRows.ts', () => ({
  openActorFrames: async (_canvasId: string, known: { id: string }[]) => ({
    frames: [],
    held: known.map((frame) => frame.id),
    aligned: true,
  }),
}))
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const { actors } = await import('../server/canvas/actor/actorClient.ts')
const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const settings = await import('../server/canvas/canvasSettings.ts')
const { runCanvasWrite, wireCanvasWrites } = await import('../server/canvas/canvasWrites.ts')
const { recover } = await import('../server/canvas/actor/actorHost.ts')
const { seedFromMemory } = await import('./support/actorSeed.ts')
const { PageCopyRefusedError } = await import('../server/canvas/actor/actorHostCommands.ts')
const { isActorCanvas } = await import('../server/canvas/actor/actorFrames.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { runOperation } = await import('../server/canvas/workBudget.ts')
const { canvasPages } = await import('../shared/pages.ts')

/* Copying a page of a canvas kept in an actor (server/canvas/actor/actorHostCommands.ts `copy-page`):
   the frames are copied by the actor in one commit, the page joins the server's list as that
   commit is applied. Held against the same copy on a canvas the server writes itself. Against
   the local actor runtime
   (`bun run test:actors`); skipped without one. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const ada: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }

type Sent = { canvasId: string; type: string }
const sent: Sent[] = []

type Made = { canvasId: string; pageId: string; otherPageId: string; home: string; detail: string; elsewhere: string }

/** A canvas with a page of two frames (Home links to Detail and to a frame on another page;
 *  the page's prototype starts on Home; it has a color and a guide) and a second page. */
function makeCanvas(name: string): Made {
  const canvas = store.createCanvas(name, 'ada')
  const canvasId = canvas.id
  const pageId = canvasPages(canvas)[0]!.id
  return runOperation('test setup', canvasId, () => {
    const other = actions.createCanvasPage(canvasId, 'Later', ada)!.page
    const elsewhere = actions.createFrame(canvasId, { name: 'Elsewhere', pageId: other.id, html: '<p>Far</p>' }, ada)!
    const section = { id: 'shop', name: 'Shop', x: 0, y: 0, width: 500, height: 500 }
    actions.setSections(canvasId, pageId, [section], ada)
    actions.setSections(canvasId, other.id, [section], ada)
    const link = (pageId: string) =>
      `<a data-doop-action="${sectionAction({ pageId, sectionId: section.id })}">Shop</a>`
    const detail = actions.createFrame(
      canvasId,
      { name: 'Detail', pageId, html: `<main>${link(pageId)}${link(other.id)}</main>` },
      ada,
    )!
    const home = actions.createFrame(
      canvasId,
      {
        name: 'Home',
        pageId,
        html: `<main><a data-doop-on="click" data-doop-action="navigate:${detail.id}">In</a><a data-doop-on="click" data-doop-action="navigate:${elsewhere.id}">Out</a></main>`,
      },
      ada,
    )!
    settings.setFlowStart(canvasId, pageId, home.id)
    settings.setPageBackground(canvasId, pageId, '#112233')
    settings.setGuide(canvasId, { id: `guide-${canvasId}`, pageId, axis: 'v', at: 120 })
    return { canvasId, pageId, otherPageId: other.id, home: home.id, detail: detail.id, elsewhere: elsewhere.id }
  })
}

const duplicate = (made: Made, pageId = made.pageId) =>
  runOperation('test', made.canvasId, () => actions.duplicatePage(made.canvasId, pageId, ada))

/** What a copy made, as every host should make it: ids and clocks left out, links by frame name. */
function shapeOf(made: Made, copy: NonNullable<Awaited<ReturnType<typeof duplicate>>>) {
  const canvas = store.getCanvas(made.canvasId)!
  const named = new Map(canvas.frames.map((frame) => [frame.id, `${frame.name}@${frame.pageId === copy.page.id}`]))
  const links = (html: string) => [...html.matchAll(/navigate:([\w-]+)/g)].map((match) => named.get(match[1]!))
  return {
    pages: canvasPages(canvas).map((page) => page.name),
    page: { name: copy.page.name, background: copy.page.background, start: named.get(copy.page.startFrameId ?? '') },
    frames: copy.frames
      .map((frame) => ({
        name: frame.name,
        onCopy: frame.pageId === copy.page.id,
        fresh: ![made.home, made.detail, made.elsewhere].includes(frame.id),
        inMemory: store.getFrame(frame.id)?.html === frame.html,
        links: links(frame.html),
        updatedBy: frame.updatedBy,
        approval: frame.approval ?? null,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    guides: (canvas.guides ?? []).map((guide) => ({ onCopy: guide.pageId === copy.page.id, at: guide.at })),
  }
}

describe.skipIf(!ACTORS)('copying a page of a canvas kept in an actor', { timeout: 120_000 }, () => {
  let local: Made
  let claimed: Made

  beforeAll(async () => {
    wireCanvasWrites()
    actions.wire(
      (canvasId: string, message: { type: string }) => void sent.push({ canvasId, type: message.type }),
      () => {},
    )
    local = makeCanvas('the server’s own')
    claimed = makeCanvas('claimed for its actor')
    await seedFromMemory(claimed.canvasId)
  })

  const heldByActor = async (canvasId: string) => (await actors.CanvasActor.get(canvasId).index()).frames.length

  it('copies a page of an actor canvas as the local host copies it', async () => {
    expect(isActorCanvas(claimed.canvasId)).toBe(true)
    const sentBefore = sent.length
    const copies = { local: await duplicate(local), actor: await duplicate(claimed) }
    expect(copies.actor).toBeDefined()
    for (const copy of [copies.local!, copies.actor!]) {
      expect(copy.page.sections).toEqual(copy.source.sections)
      const detail = copy.frames.find((frame) => frame.name === 'Detail')!
      expect(detail.html).toContain(sectionAction({ pageId: copy.page.id, sectionId: 'shop' }))
      expect(detail.html).toContain(sectionAction({ pageId: copy.pages.at(-1)!.id, sectionId: 'shop' }))
      expect(detail.html).not.toContain(sectionAction({ pageId: copy.source.id, sectionId: 'shop' }))
    }
    const shapes = { local: shapeOf(local, copies.local!), actor: shapeOf(claimed, copies.actor!) }
    expect(shapes.actor).toEqual(shapes.local)
    expect(shapes.actor).toEqual({
      pages: ['Page 1', 'Page 1 copy', 'Later'],
      page: { name: 'Page 1 copy', background: '#112233', start: 'Home@true' },
      frames: [
        { name: 'Detail', onCopy: true, fresh: true, inMemory: true, links: [], updatedBy: 'Ada', approval: null },
        {
          name: 'Home',
          onCopy: true,
          fresh: true,
          inMemory: true,
          /* the link within the page follows the copy; the link to another page stays */
          links: ['Detail@true', 'Elsewhere@false'],
          updatedBy: 'Ada',
          approval: null,
        },
      ],
      guides: [
        { onCopy: false, at: 120 },
        { onCopy: true, at: 120 },
      ],
    })

    /* the actor holds the copies, on the new page, linked as memory holds them */
    const copy = copies.actor!
    const held = await actors.CanvasActor.get(claimed.canvasId).renderedFrames(copy.frames.map((frame) => frame.id))
    expect(held.frames.map((frame) => frame.pageId)).toEqual([copy.page.id, copy.page.id])
    for (const frame of held.frames) expect(frame.html).toBe(store.getFrame(frame.id)!.html)
    expect(await heldByActor(claimed.canvasId)).toBe(5)

    /* said once, as the page's copy, and shown to the room: the list, the guide, each frame */
    const lines = (canvasId: string) => activityOf(canvasId).map((item) => item.message)
    expect(lines(claimed.canvasId)[0]).toBe('duplicated page “Page 1” as “Page 1 copy”')
    expect(lines(claimed.canvasId).filter((line) => line.startsWith('created frame'))).toEqual(
      lines(local.canvasId).filter((line) => line.startsWith('created frame')),
    )
    const told = (canvasId: string) =>
      sent
        .slice(sentBefore)
        .filter((entry) => entry.canvasId === canvasId && entry.type !== 'activity')
        .map((entry) => entry.type)
        .sort()
    expect(told(claimed.canvasId)).toEqual(told(local.canvasId))
    expect(told(claimed.canvasId)).toEqual(['canvas:pages', 'frame:created', 'frame:created', 'guide'])
  })

  it('names the next copy against the list as it is, copies made at once one after another', async () => {
    const [first, second] = await Promise.all([duplicate(claimed), duplicate(claimed)])
    expect([first!.page.name, second!.page.name]).toEqual(['Page 1 copy 2', 'Page 1 copy 3'])
    expect(canvasPages(store.getCanvas(claimed.canvasId)!).map((page) => page.name)).toEqual([
      'Page 1',
      'Page 1 copy 3',
      'Page 1 copy 2',
      'Page 1 copy',
      'Later',
    ])
    expect(await heldByActor(claimed.canvasId)).toBe(9)
  })

  it('copies a page with no frames without asking the actor', async () => {
    const canvasId = claimed.canvasId
    const empty = runOperation('test setup', canvasId, () => actions.createCanvasPage(canvasId, 'Empty', ada)!.page)
    const before = await actors.CanvasActor.get(canvasId).index()
    const copy = await duplicate(claimed, empty.id)
    expect(copy).toMatchObject({ page: { name: 'Empty copy' }, frames: [] })
    expect(canvasPages(store.getCanvas(canvasId)!).map((page) => page.name)).toContain('Empty copy')
    expect((await actors.CanvasActor.get(canvasId).index()).revision).toBe(before.revision)
  })

  it('leaves nothing behind when the actor refuses the copy', async () => {
    const { canvasId } = claimed
    const canvas = store.getCanvas(canvasId)!
    /* a frame of the page goes from the actor behind the server's back: memory still lists it */
    const gone = await actors.CanvasActor.get(canvasId).run(
      { type: 'delete-frame', frameId: claimed.detail, by: 'Ada' },
      {
        leanFrames: true,
        compactFrames: true,
        parseMb: 64,
        parseMs: 5_000,
        fonts: [],
        pages: canvasPages(canvas).map((page) => page.id),
      },
      { requestId: 'behind-the-servers-back' },
    )
    expect(gone).toMatchObject({ committed: true })
    const before = {
      pages: canvasPages(canvas).map((page) => page.id),
      frames: canvas.frames.map((frame) => frame.id),
      guides: (canvas.guides ?? []).length,
      held: await heldByActor(canvasId),
    }
    await expect(duplicate(claimed)).rejects.toBeInstanceOf(PageCopyRefusedError)
    expect(canvasPages(canvas).map((page) => page.id)).toEqual(before.pages)
    expect(canvas.frames.map((frame) => frame.id)).toEqual(before.frames)
    expect((canvas.guides ?? []).length).toBe(before.guides)
    /* all or nothing: Home was not copied without Detail */
    expect(await heldByActor(canvasId)).toBe(before.held)

    /* memory brought to the actor, the next copy is of the page as it is now */
    await recover(canvasId)
    expect(store.getFrame(claimed.detail)).toBeUndefined()
    const copy = await duplicate(claimed)
    expect(copy!.frames.map((frame) => frame.name)).toEqual(['Home'])
    expect(await heldByActor(canvasId)).toBe(before.held + 1)
    expect(canvasPages(canvas).filter((page) => page.name === 'Components')).toEqual([])
  })

  it('points a link an instance takes from its component at the copy, as the local host does', async () => {
    const pair = { local: makeCanvas('instances, the server’s own'), actor: makeCanvas('instances, claimed') }
    await seedFromMemory(pair.actor.canvasId)
    const read: Record<string, { links: (string | undefined)[]; overrides: number; template: string }> = {}
    for (const side of ['local', 'actor'] as const) {
      const made = pair[side]
      const write = (command: Parameters<typeof runCanvasWrite>[1]) =>
        runOperation('test', made.canvasId, () => runCanvasWrite(made.canvasId, command))
      /* a component whose template links to a frame of the page, and an instance of it there */
      await write({
        type: 'create-component',
        from: {
          kind: 'html',
          name: 'Jump',
          html: `<a class="jump" data-doop-on="click" data-doop-action="navigate:${made.detail}">Jump</a>`,
        },
        actor: ada,
      })
      await write({
        type: 'insert-instance',
        input: { frameId: made.home, component: 'Jump', target: 'main', position: 'append' },
        actor: ada,
      })
      const copy = (await duplicate(made))!
      const home = copy.frames.find((frame) => frame.name === 'Home')!
      const defs = store.getComponents(made.canvasId)
      /* the copy as it is stored and read again: the form the actor's copy is in from the start,
         and the local host's is in once its row is read (the remapped link kept as the
         instance's override) */
      const asRead = store.wakeHtml(made.canvasId, restingHtml(home.html, defs), home.id)
      if (side === 'actor') {
        expect(home.html).toBe(asRead)
        const [held] = (await actors.CanvasActor.get(made.canvasId).renderedFrames([home.id])).frames
        expect(held!.html).toBe(home.html)
      }
      const canvas = store.getCanvas(made.canvasId)!
      const named = new Map(canvas.frames.map((frame) => [frame.id, `${frame.name}@${frame.pageId === copy.page.id}`]))
      const shown = asRead.replace(/ data-doop-overrides="[^"]*"/g, '')
      read[side] = {
        links: [...shown.matchAll(/navigate:([\w-]+)/g)].map((match) => named.get(match[1]!)),
        overrides: asRead.split('data-doop-overrides=').length - 1,
        /* the shared template still opens the original */
        template: named.get(/navigate:([\w-]+)/.exec(defs.find((def) => def.name === 'Jump')!.template)![1]!)!,
      }
    }
    expect(read.actor).toEqual(read.local)
    expect(read.actor).toEqual({
      links: ['Detail@true', 'Elsewhere@false', 'Detail@true'],
      overrides: 1,
      template: 'Detail@false',
    })
  })
})
