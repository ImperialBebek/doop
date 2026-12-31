import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ComponentDef } from '../shared/components.ts'
import type { FrameFields } from '../shared/frameFields.ts'
import type { FrameMetaCommand, FrameMetaOutcome } from '../shared/frameMetaCommands.ts'
import type { Actor, Frame } from '../shared/types.ts'
import { frameRowOf, insertFrameRow, type SqlDatabase } from '../actors/actor-db/rows.ts'
import { ActorCommandStore } from '../actors/actorCommandStore.ts'
import { ActorDefinitions } from '../actors/actorDefinitions.ts'
import { UnrenderableFrameError } from '../actors/actorWriteStore.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'
import { filedVersions } from './support/persistStandIn.ts'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())
vi.mock('../server/assets/fonts.ts', () => ({ fontsForCanvas: () => [] }))

const actions = await import('../server/canvas/actions.ts')
const { store } = await import('../server/canvas/store.ts')
const { createComponentFromHtml } = await import('../server/canvas/frames/frameComponents.ts')
const propagation = await import('../server/canvas/frames/propagation.ts')
const { FrameVersionConflict, runCanvasWrite } = await import('../server/canvas/canvasWrites.ts')
const { restingHtml } = await import('../server/canvas/frames/frameRest.ts')
const { frameMetaError } = await import('../server/canvas/pageTools.ts')
const { dryRunSettingsFor } = await import('../server/canvas/actor/actorDryRun.ts')
const { checkFrameMetaCommand, runFrameMetaCommand } = await import('../shared/frameMetaCommands.ts')
const { checkCommandObject, InvalidCommandError } = await import('../shared/frameCommands.ts')
const { normalizeFrameFields } = await import('../shared/frameFields.ts')
const { canvasPages } = await import('../shared/pages.ts')

/* The commands of the canvas write entry beyond a frame's HTML (shared/frameMetaCommands.ts),
   run twice from the same state, as tests/actorCommands.test.ts runs the HTML ones: by the
   server's local host and by a canvas actor's dry run over a SQLite with the actor's schema,
   rolled back. Both must leave the same frames and definitions and refuse alike, and the dry
   run must leave the actor's rows and the definitions it holds as they were. */

if (sqliteUnavailable) console.warn(`[skipped] ${sqliteUnavailable}`)

const human: Actor = { name: 'Ada', kind: 'user', color: '#2743ee' }
const agent: Actor = { name: 'Doop', kind: 'agent', color: '#000' }
const ada = { id: 'ada', name: 'Ada' }

const canvas = store.createCanvas('frame command parity', 'ada')
const defs = () => store.getComponents(canvas.id)
const frameOf = (id: string) => store.getFrame(id)!
const pageIds = () => canvasPages(store.getCanvas(canvas.id)!).map((page) => page.id)

/** The canvas as its actor would hold it now. */
function mirrored(): SqlDatabase {
  const db = actorDatabase()
  for (const def of defs()) {
    const { history, ...definition } = def
    db.exec(
      'INSERT INTO components (id, rev, updatedAt, def) VALUES (?, ?, ?, ?)',
      def.id,
      def.rev,
      def.updatedAt,
      JSON.stringify(definition),
    )
    for (const snapshot of history)
      db.exec(
        'INSERT INTO component_revisions (componentId, rev, snapshot) VALUES (?, ?, ?)',
        def.id,
        snapshot.rev,
        JSON.stringify(snapshot),
      )
  }
  for (const frame of store.getCanvas(canvas.id)!.frames) {
    const { html, rendered: _rendered, ...fields } = frame
    insertFrameRow(db, { ...frameRowOf(fields), html: restingHtml(html, defs()) })
  }
  return db
}

const TABLES = ['frames', 'components', 'component_revisions', 'design_tokens', 'canvas_settings']
const dump = (db: SqlDatabase) =>
  Object.fromEntries(TABLES.map((table) => [table, db.exec(`SELECT * FROM ${table} ORDER BY rowid`)]))

let clock = 1_950_000_000_000

/** Element ids are minted from `crypto.getRandomValues`: the same bytes on both sides. */
function sameRandomBytes() {
  let seed = clock % 2147483647
  vi.spyOn(crypto, 'getRandomValues').mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array
    for (let at = 0; at < bytes.length; at++) bytes[at] = (seed = (seed * 48271) % 2147483647) & 0xff
    return array
  })
}

const fieldsOf = (frame: Frame | FrameFields): FrameFields => {
  const { html: _html, rendered: _rendered, ...fields } = frame as Frame
  return normalizeFrameFields(fields)
}

/** The same command on both hosts, at the same moment with the same random bytes: the actor's
 *  dry run first, on the canvas as it is now, then the server's write. */
async function bothHosts(
  forActor: FrameMetaCommand,
  forServer: Parameters<typeof runCanvasWrite>[1],
): Promise<{ actor: FrameMetaOutcome; saved: ComponentDef[]; server: unknown }> {
  await propagation.whenIdle()
  clock += 1000
  vi.spyOn(Date, 'now').mockReturnValue(clock)
  const db = mirrored()
  const definitions = new ActorDefinitions(db)
  const held = definitions.read()
  const before = dump(db)

  sameRandomBytes()
  db.exec('BEGIN')
  const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!), {
    definitions,
  })
  const actor = runFrameMetaCommand(actorStore, forActor)
  db.exec('ROLLBACK')
  expect(dump(db)).toEqual(before)
  const after = definitions.read()
  expect(after.length).toBe(held.length)
  after.forEach((def, at) => expect(def).toBe(held[at]))

  sameRandomBytes()
  const server = await runCanvasWrite(canvas.id, forServer).catch((error: unknown) => error)
  vi.restoreAllMocks()
  return { actor, saved: actorStore.saved, server }
}

/** The actor would have written these frames as the server did, and no definition but
 *  those the server changed. */
function expectSameFrames(actor: FrameMetaOutcome, ids: string[]) {
  expect(actor.ok).toBe(true)
  if (!actor.ok) return
  expect(actor.frames.map(fieldsOf)).toEqual(ids.map((id) => fieldsOf(frameOf(id))))
}

/** …and its HTML, as memory holds it and as it is stored. */
function expectSameHtml(actor: FrameMetaOutcome, id: string) {
  expect(actor.ok && actor.html).toEqual({ html: frameOf(id).html, stored: restingHtml(frameOf(id).html, defs()) })
}

/* the ids a stamp writes, minted by the server and handed to both hosts */
const MINTED = 'mint01'
const MINTED_IDS = ['mint02', 'mint03', 'mint04']

const page = (body: string) => `<!doctype html><html><head><style></style></head><body>${body}</body></html>`
const BADGE = '<span class="badge"><b class="badge-label" data-doop-prop="label">New</b></span>'

describe.skipIf(!!sqliteUnavailable)('a frame command run by the server and as a canvas actor’s dry run', () => {
  let screen: string
  let other: string
  let second: string

  beforeAll(async () => {
    await createComponentFromHtml(canvas.id, { name: 'Badge', html: BADGE, css: '.badge { padding: 4px }' }, human)
    screen = actions.createFrame(
      canvas.id,
      { name: 'Screen', html: page('<main><h1>Hi</h1><doop-use component="Badge" label="One"></doop-use></main>') },
      human,
    )!.id
    other = actions.createFrame(canvas.id, { name: 'Other', html: page('<p>Other</p>') }, human)!.id
    second = actions.createCanvasPage(canvas.id, 'Second', human)!.page.id
    await propagation.whenIdle()
  })
  afterEach(() => vi.restoreAllMocks())

  describe('frame-meta', () => {
    it('renames, moves, resizes and turns a frame, sending sign-off back to review', async () => {
      actions.setFrameApproval(screen, true, ada)
      const patch = { name: 'Screen two', x: 40, y: 60, width: 1280, rotation: 370 }
      const run = await bothHosts(
        { type: 'frame-meta', frameId: screen, patch, by: human.name },
        { type: 'frame-meta', frameId: screen, patch, actor: human },
      )
      expect(run.server).toMatchObject({ ok: true })
      expectSameFrames(run.actor, [screen])
      expect(frameOf(screen)).toMatchObject({ rotation: 10, approval: { status: 'needs_review' } })
    })

    it('unsets a turn of a whole circle, and locks', async () => {
      const patch = { rotation: 360, locked: true }
      const run = await bothHosts(
        { type: 'frame-meta', frameId: screen, patch, by: agent.name },
        { type: 'frame-meta', frameId: screen, patch, actor: agent },
      )
      expectSameFrames(run.actor, [screen])
      expect(frameOf(screen).rotation).toBeUndefined()
    })

    it('moves a frame to another page, in front there', async () => {
      const run = await bothHosts(
        { type: 'frame-meta', frameId: other, patch: { pageId: second }, by: human.name },
        { type: 'frame-meta', frameId: other, patch: { pageId: second }, actor: human },
      )
      expectSameFrames(run.actor, [other])
      const back = await bothHosts(
        { type: 'frame-meta', frameId: other, patch: { pageId: pageIds()[0]! }, by: human.name },
        { type: 'frame-meta', frameId: other, patch: { pageId: pageIds()[0]! }, actor: human },
      )
      expectSameFrames(back.actor, [other])
      expect(frameOf(other).z).toBeGreaterThan(frameOf(screen).z!)
    })

    it.each([
      ['nothing to update', { name: undefined }],
      ['a page the canvas does not have', { pageId: 'nope' }],
      ['a turn that is no finite angle', { rotation: Number.NaN }],
    ])('refuses %s, in the server’s words', async (_why, patch) => {
      const run = await bothHosts(
        { type: 'frame-meta', frameId: screen, patch, by: human.name },
        { type: 'frame-meta', frameId: screen, patch, actor: human },
      )
      expect(run.actor.ok).toBe(false)
      const refusal = !run.actor.ok && 'refusal' in run.actor ? run.actor.refusal : undefined
      expect(refusal).toBeDefined()
      expect(run.server).toEqual({ ok: false, error: frameMetaError(refusal!, store.getCanvas(canvas.id)!) })
    })

    it('answers a frame that is not there', async () => {
      const run = await bothHosts(
        { type: 'frame-meta', frameId: 'gone', patch: { name: 'x' }, by: human.name },
        { type: 'frame-meta', frameId: 'gone', patch: { name: 'x' }, actor: human },
      )
      expect(run.server).toEqual({ ok: false, error: 'frame gone not found' })
      expect(run.actor).toEqual({ ok: false, missing: true })
    })
  })

  describe('restack-frames', () => {
    it('places every frame in its page’s stack', async () => {
      const frames = [
        { id: screen, z: 5 },
        { id: other, z: 2.5 },
      ]
      const run = await bothHosts(
        { type: 'restack-frames', frames, by: human.name },
        { type: 'restack-frames', frames, actor: human },
      )
      expect((run.server as Frame[]).map((frame) => frame.id)).toEqual([screen, other])
      expectSameFrames(run.actor, [screen, other])
    })

    it('writes none when one frame is not there', async () => {
      const frames = [
        { id: screen, z: 9 },
        { id: 'gone', z: 1 },
      ]
      const run = await bothHosts(
        { type: 'restack-frames', frames, by: human.name },
        { type: 'restack-frames', frames, actor: human },
      )
      expect(run.server).toBeUndefined()
      expect(run.actor).toEqual({ ok: false, missing: true })
    })
  })

  describe('move-frames', () => {
    it('moves a whole section without changing frame content or sign-off', async () => {
      const pageId = pageIds()[0]!
      const one = actions.createFrame(canvas.id, { name: 'A', x: 10, y: 20 }, human)!
      const two = actions.createFrame(canvas.id, { name: 'B', x: 100, y: 20 }, human)!
      actions.setFrameApproval(one.id, true, ada)
      const frames = [
        { id: one.id, before: { x: 10, y: 20 }, after: { x: 5, y: 50, name: 'ignored' } },
        { id: two.id, before: { x: 100, y: 20 }, after: { x: 95, y: 50 } },
      ]
      const run = await bothHosts(
        { type: 'move-frames', pageId, frames, by: human.name },
        { type: 'move-frames', pageId, frames, sections: [], actor: human },
      )
      expect(run.server).toMatchObject([
        { id: one.id, x: 5, y: 50, name: 'A', approval: { status: 'ready_for_dev' } },
        { id: two.id, x: 95, y: 50 },
      ])
      expectSameFrames(run.actor, [one.id, two.id])
    })

    it('rolls back local frame placement if the section cannot be written', async () => {
      const frame = actions.createFrame(canvas.id, { name: 'Cart', x: 1, y: 2 }, human)!
      vi.spyOn(store, 'setSections').mockImplementationOnce(() => {
        throw new Error('page write failed')
      })
      const move = { id: frame.id, before: { x: 1, y: 2 }, after: { x: 10, y: 20 } }
      await expect(
        runCanvasWrite(canvas.id, {
          type: 'move-frames',
          pageId: pageIds()[0]!,
          frames: [move],
          sections: [],
          actor: human,
        }),
      ).rejects.toThrow('page write failed')
      expect(frameOf(frame.id)).toMatchObject(move.before)
    })

    it('refuses the whole group when a peer has moved one screen', async () => {
      const pageId = pageIds()[0]!
      const a = actions.createFrame(canvas.id, { name: 'First', x: 0, y: 0 }, human)!
      const b = actions.createFrame(canvas.id, { name: 'Last', x: 100, y: 0 }, human)!
      const frames = [
        { id: a.id, before: { x: 0, y: 0 }, after: { x: 10, y: 0 } },
        { id: b.id, before: { x: 100, y: 1 }, after: { x: 110, y: 0 } },
      ]
      const run = await bothHosts(
        { type: 'move-frames', pageId, frames, by: human.name },
        { type: 'move-frames', pageId, frames, sections: [], actor: human },
      )
      expect(run.server).toBeUndefined()
      expect(run.actor).toEqual({ ok: false, missing: true })
      expect(frameOf(a.id).x).toBe(0)
    })
  })

  describe('sign-off', () => {
    it('signs a frame off, keeps a sign-off already given, and withdraws it', async () => {
      const ready = await bothHosts(
        { type: 'set-approval', frameId: other, ready: true, user: ada, by: ada.name },
        { type: 'set-approval', frameId: other, ready: true, user: ada },
      )
      expectSameFrames(ready.actor, [other])
      expect(frameOf(other).approval).toMatchObject({ status: 'ready_for_dev', approvedByUserId: 'ada' })
      const again = await bothHosts(
        { type: 'set-approval', frameId: other, ready: true, user: ada, by: ada.name },
        { type: 'set-approval', frameId: other, ready: true, user: ada },
      )
      expect(again.actor).toMatchObject({ ok: true, wrote: false })
      expectSameFrames(again.actor, [other])
      const draft = await bothHosts(
        { type: 'set-approval', frameId: other, ready: false, user: ada, by: ada.name },
        { type: 'set-approval', frameId: other, ready: false, user: ada },
      )
      expectSameFrames(draft.actor, [other])
      expect(frameOf(other).approval ?? undefined).toBeUndefined()
    })

    it('refuses a sign-off of a version the frame has moved past, and a frame that is not there', async () => {
      const stale = frameOf(other).updatedAt - 1
      const run = await bothHosts(
        { type: 'set-approval', frameId: other, ready: true, user: ada, by: ada.name, ifUpdatedAt: stale },
        { type: 'set-approval', frameId: other, ready: true, user: ada, ifUpdatedAt: stale },
      )
      expect(run.server).toBeInstanceOf(FrameVersionConflict)
      expect(run.actor).toEqual({ ok: false, conflict: fieldsOf(frameOf(other)) })
      const gone = await bothHosts(
        { type: 'set-approval', frameId: 'gone', ready: true, user: ada, by: ada.name },
        { type: 'set-approval', frameId: 'gone', ready: true, user: ada },
      )
      expect(gone.server).toBeUndefined()
      expect(gone.actor).toEqual({ ok: false, missing: true })
    })

    it('signs off for a person through an agent, recording the agent', async () => {
      const run = await bothHosts(
        {
          type: 'agent-approval',
          frameId: other,
          status: 'ready_for_dev',
          user: ada,
          by: agent.name,
          streaming: false,
        },
        { type: 'agent-approval', frameId: other, status: 'ready_for_dev', user: ada, actor: agent },
      )
      expect(run.server).toMatchObject({ ok: true })
      expectSameFrames(run.actor, [other])
      expect(frameOf(other).approval).toMatchObject({ approvedVia: agent.name, approvedBy: 'Ada' })
      const draft = await bothHosts(
        { type: 'agent-approval', frameId: other, status: 'draft', user: ada, by: agent.name, streaming: false },
        { type: 'agent-approval', frameId: other, status: 'draft', user: ada, actor: agent },
      )
      expectSameFrames(draft.actor, [other])
    })

    it('refuses an agent’s sign-off while the design streams in, and a frame that is not there', async () => {
      await runCanvasWrite(canvas.id, {
        type: 'append-frame-html',
        frameId: other,
        chunk: '<main><p>Streaming',
        actor: agent,
        start: true,
      })
      expect(actions.isFrameStreaming(other)).toBe(true)
      const run = await bothHosts(
        { type: 'agent-approval', frameId: other, status: 'ready_for_dev', user: ada, by: agent.name, streaming: true },
        { type: 'agent-approval', frameId: other, status: 'ready_for_dev', user: ada, actor: agent },
      )
      expect(run.server).toEqual({
        ok: false,
        error: 'the design is still streaming — wait for it to finish before approving it',
      })
      expect(run.actor).toEqual({ ok: false, streaming: true })
      /* a stamp is refused too, mid-stream */
      const stamp = await bothHosts(
        {
          type: 'stamp-element-id',
          frameId: other,
          selector: 'body > main',
          by: 'Ada',
          streaming: true,
          elementId: MINTED,
        },
        { type: 'stamp-element-id', frameId: other, selector: 'body > main', by: 'Ada', elementId: MINTED },
      )
      expect(stamp.server).toBeUndefined()
      expect(stamp.actor).toEqual({ ok: false, streaming: true })
      await runCanvasWrite(canvas.id, {
        type: 'append-frame-html',
        frameId: other,
        chunk: '</p></main>',
        actor: agent,
        done: true,
      })
      expect(actions.isFrameStreaming(other)).toBe(false)
      const gone = await bothHosts(
        { type: 'agent-approval', frameId: 'gone', status: 'draft', user: ada, by: agent.name, streaming: false },
        { type: 'agent-approval', frameId: 'gone', status: 'draft', user: ada, actor: agent },
      )
      expect(gone.server).toEqual({ ok: false, error: 'no frame with id gone' })
      expect(gone.actor).toEqual({ ok: false, missing: true })
    })
  })

  describe('element ids', () => {
    it('stamps an id into an element as an annotation, and finds one already there', async () => {
      actions.setFrameApproval(screen, true, ada)
      const author = frameOf(screen).updatedBy
      const version = frameOf(screen).updatedAt
      const run = await bothHosts(
        {
          type: 'stamp-element-id',
          frameId: screen,
          selector: 'body > main > h1',
          by: 'Commenter',
          streaming: false,
          elementId: MINTED,
        },
        { type: 'stamp-element-id', frameId: screen, selector: 'body > main > h1', by: 'Commenter', elementId: MINTED },
      )
      const server = run.server as { id: string; frame: Frame }
      expect(server.id).toBe(MINTED)
      expect(run.actor).toMatchObject({ ok: true, wrote: true, elementId: MINTED })
      expectSameFrames(run.actor, [screen])
      expectSameHtml(run.actor, screen)
      /* an annotation: sign-off stands, and the commenter did not edit the design: the author
         stays and the version moves one step, not to now (both hosts, `expectSameFrames`) */
      expect(frameOf(screen).approval?.status).toBe('ready_for_dev')
      expect(author).not.toBe('Commenter')
      expect(frameOf(screen).updatedBy).toBe(author)
      expect(frameOf(screen).updatedAt).toBe(version + 1)
      const again = await bothHosts(
        {
          type: 'stamp-element-id',
          frameId: screen,
          selector: 'body > main > h1',
          by: 'Ada',
          streaming: false,
          elementId: MINTED,
        },
        { type: 'stamp-element-id', frameId: screen, selector: 'body > main > h1', by: 'Ada', elementId: MINTED },
      )
      expect(again.actor).toMatchObject({ ok: true, wrote: false, elementId: server.id })
      expect(again.server).toMatchObject({ id: server.id })
    })

    it('stamps nothing into a frame that has moved past the version it is asked for', async () => {
      const { html, updatedAt } = frameOf(screen)
      const stamp = {
        type: 'stamp-element-id' as const,
        frameId: screen,
        selector: 'body > main',
        by: 'Ada',
        elementId: 'opened',
        ifUpdatedAt: updatedAt - 1,
      }
      const run = await bothHosts({ ...stamp, streaming: false }, stamp)
      expect(run.server).toBeInstanceOf(FrameVersionConflict)
      expect(run.actor).toMatchObject({ ok: false, conflict: { id: screen, updatedAt } })
      expect(frameOf(screen).html).toBe(html)
    })

    it('refuses a selector that names nothing, or not the element described', async () => {
      const nowhere = await bothHosts(
        {
          type: 'stamp-element-id',
          frameId: screen,
          selector: 'body > aside',
          by: 'Ada',
          streaming: false,
          elementId: MINTED,
        },
        { type: 'stamp-element-id', frameId: screen, selector: 'body > aside', by: 'Ada', elementId: MINTED },
      )
      expect(nowhere.server).toBeUndefined()
      expect(nowhere.actor).toEqual({ ok: false, unresolved: true })
      const unlike = await bothHosts(
        {
          type: 'stamp-element-id',
          frameId: screen,
          selector: 'body > main',
          by: 'Ada',
          like: '<nav>',
          streaming: false,
          elementId: MINTED,
        },
        {
          type: 'stamp-element-id',
          frameId: screen,
          selector: 'body > main',
          by: 'Ada',
          like: '<nav>',
          elementId: MINTED,
        },
      )
      expect(unlike.server).toBeUndefined()
      expect(unlike.actor).toEqual({ ok: false, unresolved: true })
    })

    it('stamps several selectors in one write, under the frame’s last writer', async () => {
      const selectors = ['body > main', 'body > aside', 'body > main > h1']
      const { updatedBy: author, updatedAt: version } = frameOf(screen)
      const run = await bothHosts(
        { type: 'stamp-element-ids', frameId: screen, selectors, streaming: false, ids: MINTED_IDS },
        { type: 'stamp-element-ids', frameId: screen, selectors, ids: MINTED_IDS },
      )
      const server = run.server as { frame: Frame; stamps: unknown[] }
      expect(run.actor.ok && run.actor.stamps).toEqual(server.stamps)
      expect(server.stamps).toEqual([{ id: 'mint02' }, { lost: true }, { id: MINTED }])
      expectSameFrames(run.actor, [screen])
      expectSameHtml(run.actor, screen)
      expect(frameOf(screen)).toMatchObject({ updatedBy: author, updatedAt: version + 1 })
      const gone = await bothHosts(
        { type: 'stamp-element-ids', frameId: 'gone', selectors, streaming: false, ids: MINTED_IDS },
        { type: 'stamp-element-ids', frameId: 'gone', selectors, ids: MINTED_IDS },
      )
      expect(gone.server).toBeUndefined()
      expect(gone.actor).toEqual({ ok: false, missing: true })
    })
  })

  describe('restore-version', () => {
    it('puts a version back, rendered from the components as they are now', async () => {
      const old = page('<main><h2>Before</h2><doop-use component="Badge" label="Old"></doop-use></main>')
      const prepared = await runCanvasWrite(canvas.id, {
        type: 'create-frame',
        input: { name: 'Scratch', html: old },
        actor: human,
      })
      const scratch = (prepared as Frame).id
      const version = { html: restingHtml(frameOf(scratch).html, defs()), width: 900, height: 700 }
      /* a deleted frame's version too: the frame is what is missing below */
      for (const frameId of [screen, 'gone'])
        filedVersions.push({
          ...version,
          id: 'v1',
          frameId,
          canvasId: canvas.id,
          savedBy: 'Ada',
          savedAt: 1,
          htmlBytes: version.html.length,
        })
      await runCanvasWrite(canvas.id, { type: 'delete-frame', frameId: scratch, actor: human })
      actions.setFrameApproval(screen, true, ada)
      const run = await bothHosts(
        { type: 'restore-version', frameId: screen, version, by: human.name },
        { type: 'restore-version', frameId: screen, versionId: 'v1', actor: human },
      )
      expect(run.server).toMatchObject({ frame: { id: screen } })
      /* what it replaced, as the server answers it (whether an agent wrote that is the server's) */
      expect(run.actor.ok && run.actor.replaced).toEqual((run.server as { replaced: unknown }).replaced)
      expectSameFrames(run.actor, [screen])
      expectSameHtml(run.actor, screen)
      expect(frameOf(screen)).toMatchObject({ width: 900, approval: { status: 'needs_review' } })
      expect(frameOf(screen).html).toContain('Old')
      /* the version again: nothing to write */
      const again = await bothHosts(
        { type: 'restore-version', frameId: screen, version, by: human.name },
        { type: 'restore-version', frameId: screen, versionId: 'v1', actor: human },
      )
      expect(again.actor).toMatchObject({ ok: true, wrote: false })
      expectSameFrames(again.actor, [screen])
      const gone = await bothHosts(
        { type: 'restore-version', frameId: 'gone', version, by: human.name },
        { type: 'restore-version', frameId: 'gone', versionId: 'v1', actor: human },
      )
      expect(gone.server).toBeUndefined()
      expect(gone.actor).toEqual({ ok: false, missing: true })
    })
  })

  describe('delete-frame', () => {
    it('deletes a frame, and releases the main it held', async () => {
      const chip = (await createComponentFromHtml(canvas.id, { name: 'Chip', html: '<i class="chip">Chip</i>' }, human))
        .component
      const mains = chip.mainFrameId!
      const run = await bothHosts(
        { type: 'delete-frame', frameId: mains, by: human.name },
        { type: 'delete-frame', frameId: mains, actor: human },
      )
      expect(run.server).toMatchObject({ id: mains })
      expect(store.getFrame(mains)).toBeUndefined()
      expect(run.actor).toMatchObject({ ok: true, wrote: true, frames: [] })
      expect(run.actor.ok && run.actor.deleted && fieldsOf(run.actor.deleted)).toEqual(fieldsOf(run.server as Frame))
      /* every main the frame held, released as the server released it */
      const released = defs().filter((def) => run.saved.some((saved) => saved.id === def.id))
      expect(run.saved.map((def) => def.id)).toContain(chip.id)
      expect(run.saved).toEqual(released)
      expect(defs().find((def) => def.id === chip.id)!.mainFrameId).toBeNull()
    })

    it('moves a main the deleted frame held to another frame still carrying its marker', async () => {
      const tag = (await createComponentFromHtml(canvas.id, { name: 'Tag', html: '<u class="tag">Tag</u>' }, human))
        .component
      const mains = tag.mainFrameId!
      /* a frame that carries the main's marker too (as a pasted copy of the main would) */
      const holder = actions.createFrame(canvas.id, { name: 'Holder', html: page('<p>Holder</p>') }, human)!.id
      store.getFrame(holder)!.html = page(`<u class="tag" data-doop-component="${tag.id}">Tag</u>`)
      const run = await bothHosts(
        { type: 'delete-frame', frameId: mains, by: human.name },
        { type: 'delete-frame', frameId: mains, actor: human },
      )
      expect(run.server).toMatchObject({ id: mains })
      expect(defs().find((def) => def.id === tag.id)!.mainFrameId).toBe(holder)
      expect(run.saved.find((def) => def.id === tag.id)).toEqual(defs().find((def) => def.id === tag.id))
    })

    it('refuses a version the frame has moved past, and a frame that is not there', async () => {
      const stale = frameOf(other).updatedAt - 1
      const run = await bothHosts(
        { type: 'delete-frame', frameId: other, by: human.name, ifUpdatedAt: stale },
        { type: 'delete-frame', frameId: other, actor: human, ifUpdatedAt: stale },
      )
      expect(run.server).toBeInstanceOf(FrameVersionConflict)
      expect(run.actor).toEqual({ ok: false, conflict: fieldsOf(frameOf(other)) })
      const gone = await bothHosts(
        { type: 'delete-frame', frameId: 'gone', by: human.name },
        { type: 'delete-frame', frameId: 'gone', actor: human },
      )
      expect(gone.server).toBeUndefined()
      expect(gone.actor).toEqual({ ok: false, missing: true })
    })
  })

  it.each([
    ['not an object', 'x'],
    ['an unknown type', { type: 'move-frame', frameId: 'f', by: 'Ada' }],
    ['no frame id', { type: 'delete-frame', frameId: '', by: 'Ada' }],
    ['no writer', { type: 'frame-meta', frameId: 'f', patch: {} }],
    ['a patch of a field it cannot change', { type: 'frame-meta', frameId: 'f', patch: { html: '' }, by: 'Ada' }],
    ['a patch with a field of the wrong kind', { type: 'frame-meta', frameId: 'f', patch: { x: '1' }, by: 'Ada' }],
    ['a place that is not finite', { type: 'restack-frames', frames: [{ id: 'f', z: Infinity }], by: 'Ada' }],
    ['places that are not a list', { type: 'restack-frames', frames: {}, by: 'Ada' }],
    [
      'a move missing the starting point',
      { type: 'move-frames', pageId: 'a', frames: [{ id: 'f', after: { x: 0, y: 1 } }], by: 'Ada' },
    ],
    ['a sign-off without a person', { type: 'set-approval', frameId: 'f', ready: true, by: 'Ada' }],
    [
      'an agent’s sign-off of an unknown status',
      { type: 'agent-approval', frameId: 'f', status: 'done', user: ada, by: 'Doop', streaming: false },
    ],
    [
      'an agent’s sign-off not saying whether it streams',
      { type: 'agent-approval', frameId: 'f', status: 'draft', user: ada, by: 'Doop' },
    ],
    ['a restore without a version', { type: 'restore-version', frameId: 'f', by: 'Ada' }],
    ['a version without a size', { type: 'restore-version', frameId: 'f', version: { html: '', width: 1 }, by: 'Ada' }],
    ['a stamp without a selector', { type: 'stamp-element-id', frameId: 'f', by: 'Ada', streaming: false }],
    ['stamps of no selectors', { type: 'stamp-element-ids', frameId: 'f', selectors: [1], streaming: false }],
    [
      'more stamps than one write makes',
      { type: 'stamp-element-ids', frameId: 'f', selectors: Array(501).fill('body'), streaming: false },
    ],
    [
      'a selector longer than a stamp reads',
      { type: 'stamp-element-ids', frameId: 'f', selectors: ['b'.repeat(20_001)], streaming: false },
    ],
    [
      'ids that are not one per selector',
      { type: 'stamp-element-ids', frameId: 'f', selectors: ['body'], streaming: false, ids: [] },
    ],
    [
      'an id that is not an element id',
      { type: 'stamp-element-id', frameId: 'f', selector: 'body', by: 'Ada', streaming: false, elementId: 'X' },
    ],
    ['a page copy onto no page', { type: 'copy-frames', copies: [{ from: 'a', to: 'b' }], pageId: '', by: 'Ada' }],
    ['a page copy of frames that are not a list', { type: 'copy-frames', copies: {}, pageId: 'p', by: 'Ada' }],
    [
      'a page copy naming a frame twice',
      {
        type: 'copy-frames',
        copies: [
          { from: 'a', to: 'b' },
          { from: 'a', to: 'c' },
        ],
        pageId: 'p',
        by: 'Ada',
      },
    ],
    [
      'a page copy under an id of a frame it copies',
      {
        type: 'copy-frames',
        copies: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'c' },
        ],
        pageId: 'p',
        by: 'Ada',
      },
    ],
    ['no type', { frameId: 'f', by: 'Ada' }],
  ])('refuses a command with %s before it reads anything', (_why, command) => {
    expect(() => checkFrameMetaCommand(command)).toThrow(InvalidCommandError)
    const db = mirrored()
    const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!))
    expect(() => runFrameMetaCommand(actorStore, command as FrameMetaCommand)).toThrow(InvalidCommandError)
  })

  it.each([
    ['null', null],
    ['a number', 42],
    ['a list', []],
    ['an object without a type', {}],
  ])('refuses %s as a command before anything is read', (_why, command) => {
    expect(() => checkCommandObject(command)).toThrow(InvalidCommandError)
  })

  it('refuses to stamp a frame it cannot render whole, rather than stamp placeholders', () => {
    const db = mirrored()
    /* a frame whose stored reference names a component the canvas does not have */
    const { html: _html, rendered: _rendered, ...fields } = frameOf(screen)
    insertFrameRow(db, {
      ...frameRowOf({ ...fields, id: 'lost' }),
      html: page('<main><h1>Hi</h1><doop-use component="cmp-nowhere" id="u1"></doop-use></main>'),
    })
    const before = dump(db)
    const actorStore = new ActorCommandStore(db, canvas.id, dryRunSettingsFor(store.getCanvas(canvas.id)!))
    const stamp: FrameMetaCommand = {
      type: 'stamp-element-id',
      frameId: 'lost',
      selector: 'body > main > h1',
      by: 'Ada',
      streaming: false,
      elementId: MINTED,
    }
    expect(actorStore.readHtml('lost')).toContain('data-doop-lost-use')
    expect(() => runFrameMetaCommand(actorStore, stamp)).toThrow(UnrenderableFrameError)
    const many: FrameMetaCommand = {
      type: 'stamp-element-ids',
      frameId: 'lost',
      selectors: ['body > main > h1'],
      streaming: false,
      ids: [MINTED],
    }
    expect(() => runFrameMetaCommand(actorStore, many)).toThrow(UnrenderableFrameError)
    expect(dump(db)).toEqual(before)
  })
})
