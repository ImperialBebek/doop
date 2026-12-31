import { socketText } from '../server/lib/socketText.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { actors } from '../server/canvas/actor/actorClient.ts'
import type { ActorFrame, ActorSeed, DryRunSettings, RunResult } from '../actors/actor'
import { seedActorCanvas } from '../server/canvas/actor/actorFrames'
import { unloadHtml } from '../server/canvas/frames/frameHtml'
import type { Canvas } from '../shared/types'

/* How a canvas's actor is filled: seeded once, whole or in parts. And the request ids that make a
   repeated command answer what it answered the first time. Against the local actor runtime (`bun run
   test:actors`); skipped without one. */

const ACTORS = !!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL
const SETTINGS: DryRunSettings = { leanFrames: true, compactFrames: true, fonts: [], pages: ['page-1'] }

const frame = (canvasId: string, id: string, html = `<p>${id}</p>`): ActorFrame => ({
  id,
  canvasId,
  name: id,
  x: 0,
  y: 0,
  width: 400,
  height: 300,
  html,
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Ada',
})
/* a seed in one part */
const whole = { seedId: 'whole', done: true }
const empty: ActorSeed = { frames: [], components: [], revisions: [], tokens: [], settings: {} }
const committed = (result: RunResult) => {
  if (!('committed' in result) || !result.committed) throw new Error(`not committed: ${JSON.stringify(result)}`)
  return result
}

describe.skipIf(!ACTORS)('how a canvas actor is filled', { timeout: 120_000 }, () => {
  const fresh = () => {
    const canvasId = `writer-${randomUUID()}`
    return { canvasId, actor: actors.CanvasActor.get(canvasId) }
  }

  it('commits a direct property and retains one exact history version until the server files it', async () => {
    const { canvasId, actor } = fresh()
    const { history: _history, ...def } = blankComponent(() => 'cbutton001', { name: 'Badge', by: 'Ada', now: 1 })
    const button = {
      ...def,
      rev: 1,
      template: '<b data-doop-part="root" data-doop-prop="label">Buy</b>',
      props: [{ name: 'label', type: 'text' }],
    }
    const html =
      '<!-- leave this alone --><doop-use component="cbutton001" id="abc123"></doop-use><p  id="sibling">Buy</p>'
    const target = frame(canvasId, 'screen', html)
    target.approval = {
      status: 'ready_for_dev',
      approvedBy: 'Ada',
      approvedByUserId: 'ada',
      approvedAt: 1,
      approvedFrameUpdatedAt: 1,
    }
    await actor.seed(
      { ...empty, frames: [target], components: [{ id: button.id, rev: 1, updatedAt: 1, def: button }] },
      whole,
    )
    const by = { name: 'Grace', kind: 'user', color: '#000', clientId: 'tab' } as const
    const edit = {
      type: 'set-component-property',
      canvasId,
      frameId: target.id,
      requestId: `actor:${Date.now()}:label`,
      baseVersion: 1,
      componentId: button.id,
      revision: 1,
      instanceId: 'abc123',
      property: 'label',
      expected: { kind: 'inherit' },
      expectedValue: 'Buy',
      next: { kind: 'literal', value: 'Pay' },
    }
    const send = (input: Record<string, unknown>, principal = 'grace') =>
      actor.propertyEdit(target.id, principal, input, by)
    expect(await actor.propertyEdit('other', 'grace', edit, by)).toMatchObject({ kind: 'conflict' })
    expect(await send({ ...edit, binding: 'forged' })).toMatchObject({ kind: 'invalid' })
    expect(await send({ ...edit, next: { kind: 'inherit' }, requestId: edit.requestId + '-noop' })).toMatchObject({
      kind: 'committed',
      changed: false,
    })
    expect(await actor.pendingPropertyVersion(target.id)).toBeNull()
    expect((await actor.index()).revision).toBe(1)
    const saved = await send(edit)
    if (saved.kind !== 'committed') throw new Error(JSON.stringify(saved))
    expect(saved.event).toMatchObject({
      type: 'committed-write',
      revision: 2,
      source: { kind: 'browser', by, property: true, requestId: edit.requestId },
      frames: [{ id: target.id, htmlChanged: true, updatedAt: saved.version }],
    })
    expect(JSON.stringify(saved.event)).not.toContain('doop-use')
    expect(await actor.frames([target.id])).toMatchObject([
      {
        html: html.replace('></doop-use>', ' label="Pay"></doop-use>'),
        updatedBy: 'Grace',
        updatedAt: saved.version,
        approval: { status: 'needs_review' },
      },
    ])
    expect(saved.reference).toMatchObject({ baseVersion: 1, after: expect.stringContaining('label="Pay"') })
    expect(await send(edit)).toEqual({ ...saved, reference: undefined, kind: 'repeated' })
    expect(await send(edit, 'another-user')).toMatchObject({ kind: 'conflict' })
    const undo = {
      type: 'reverse-component-property',
      canvasId,
      frameId: target.id,
      requestId: `actor:${Date.now()}:undo`,
      targetRequestId: edit.requestId,
    }
    await actor.acknowledgePropertyVersion(target.id, 'obsolete')
    expect(await actor.pendingPropertyVersion(target.id)).toMatchObject({
      requestId: edit.requestId,
      html,
      updatedAt: 1,
      updatedBy: 'Ada',
    })
    expect(await send(undo)).toMatchObject({ kind: 'pending' })
    expect((await actor.index()).revision).toBe(2)
    await actor.acknowledgePropertyVersion(target.id, edit.requestId)
    expect(await send(undo, 'another-user')).toMatchObject({ kind: 'conflict' })
    expect(await send(undo)).toMatchObject({ kind: 'committed', event: { revision: 3 } })
    expect((await actor.frames([target.id]))[0]!.html).toBe(html)
    await actor.acknowledgePropertyVersion(target.id, edit.requestId)
    expect(await actor.pendingPropertyVersion(target.id)).toMatchObject({ requestId: undo.requestId })
    await actor.destroy()
    expect(await actor.pendingPropertyVersion(target.id)).toBeNull()
    expect(await send(edit)).toMatchObject({ kind: 'conflict' })
  })

  it('seeds an empty actor whole, and refuses a seed into one that holds anything', async () => {
    const { canvasId, actor } = fresh()
    const seed: ActorSeed = {
      frames: [frame(canvasId, 'copied')],
      components: [{ id: 'badge', rev: 2, updatedAt: 1, def: { id: 'badge', name: 'Badge' } }],
      revisions: [{ componentId: 'badge', rev: 1, snapshot: { rev: 1 } }],
      tokens: [{ name: '--ink', order: 0, updatedAt: 1, token: { name: '--ink', value: '#111' } }],
      settings: { tokenThemes: ['dark'] },
    }
    expect(await actor.seed(seed, whole)).toEqual({ revision: 1 })
    expect(await actor.frames(['copied'])).toMatchObject([{ id: 'copied', html: '<p>copied</p>' }])
    expect(await actor.content()).toMatchObject({
      revision: 1,
      components: [{ id: 'badge', rev: 2 }],
      revisions: [{ componentId: 'badge', rev: 1 }],
      tokens: [{ name: '--ink', token: { value: '#111' } }],
      settings: { tokenThemes: ['dark'] },
    })

    /* seeded once: a second seed writes nothing */
    expect(await actor.seed({ ...seed, frames: [frame(canvasId, 'over')] }, whole)).toEqual({
      refused: 'not-empty',
      revision: 1,
    })
    expect((await actor.index()).frames.map((entry) => entry.id)).toEqual(['copied'])
  })

  it('takes a seed in parts under one id, complete only once the last part lands', async () => {
    const { canvasId, actor } = fresh()
    const part = (id: string): ActorSeed => ({
      frames: [frame(canvasId, id)],
      components: [],
      revisions: [],
      tokens: [],
      settings: {},
    })
    expect(await actor.seed(part('one'), { seedId: 's', done: false })).toEqual({
      revision: 0,
    })
    /* another seed finds the actor holding something */
    expect(await actor.seed(part('other'), { seedId: 't', done: true })).toMatchObject({ refused: 'not-empty' })
    expect(await actor.seed(part('two'), { seedId: 's', done: true })).toEqual({
      revision: 1,
    })
    expect((await actor.index()).frames.map((entry) => entry.id).sort()).toEqual(['one', 'two'])
    /* done: the same id is refused like any other */
    expect(await actor.seed(part('three'), { seedId: 's', done: true })).toMatchObject({ refused: 'not-empty' })
  })

  it('copies a canvas larger than one request into its actor in parts, whole', async () => {
    const canvasId = `writer-${randomUUID()}`
    const frames = ['a', 'b', 'c'].map((id) => frame(canvasId, id, `<p>${id.repeat(50)}</p>`))
    const badge = { id: 'badge', name: 'Badge', rev: 3, updatedAt: 1, history: [{ rev: 1 }, { rev: 2 }] }
    const canvas = {
      id: canvasId,
      name: 'Big',
      createdAt: 1,
      updatedAt: 1,
      frames,
      components: [badge],
      tokens: [{ name: '--ink', order: 0, updatedAt: 1 }],
      tokenThemes: ['dark'],
    } as unknown as Canvas
    /* a limit one frame fits: each frame, the component, each of its revisions and the token in a part of its own */
    /* one is a large frame's copy, which memory does not hold */
    const [, , large] = frames
    unloadHtml(large!)
    const stored = new Map([['c', { html: '<p>As stored</p>', assets: new Set<string>() }]])
    expect(await seedActorCanvas(canvas, stored, 60)).toEqual({ revision: 1 })
    const actor = actors.CanvasActor.get(canvasId)
    expect((await actor.index()).frames.map((entry) => entry.id).sort()).toEqual(['a', 'b', 'c'])
    expect((await actor.frame('c'))?.html).toBe('<p>As stored</p>')
    expect(await actor.content()).toMatchObject({
      revision: 1,
      components: [{ id: 'badge', rev: 3 }],
      revisions: [
        { componentId: 'badge', rev: 1 },
        { componentId: 'badge', rev: 2 },
      ],
      tokens: [{ name: '--ink' }],
      settings: { tokenThemes: ['dark'] },
    })
  })

  it('refuses a browser edit it has no settings for, and writes nothing', async () => {
    const { canvasId, actor } = fresh()
    await actor.seed({ ...empty, frames: [frame(canvasId, 'held')] }, whole)
    const revision = (await actor.index()).revision
    /* a browser's edit is run as a command with the settings the server sends (`configure`):
       none sent yet, it is refused and written nowhere */
    const socket = await openSocket(canvasId)
    const answer = await socket.edit('held', { html: '<p>browser</p>' })
    expect(answer).toMatchObject({ type: 'error', code: 'unconfigured' })
    socket.close()
    expect((await actor.index()).revision).toBe(revision)
    expect((await actor.frame('held'))?.html).toBe('<p>held</p>')
  })

  it('keeps the last 100 request ids, and runs an older one again', async () => {
    const { canvasId, actor } = fresh()
    await actor.seed({ ...empty, frames: [frame(canvasId, 'named')] }, whole)
    const rename = (name: string) => ({ type: 'frame-meta' as const, frameId: 'named', patch: { name }, by: 'Ada' })
    const ids = Array.from({ length: 101 }, () => randomUUID())
    const answers: RunResult[] = []
    for (const [n, requestId] of ids.entries())
      answers.push(committed(await actor.run(rename(`name ${n}`), SETTINGS, { requestId })))
    /* the newest 100 are answered as they were; the first is gone, and runs again */
    expect(await actor.run(rename('name 1'), SETTINGS, { requestId: ids[1]! })).toMatchObject({
      repeated: true,
      revision: committed(answers[1]!).revision,
    })
    expect(await actor.run(rename('name 100'), SETTINGS, { requestId: ids[100]! })).toMatchObject({
      repeated: true,
      revision: committed(answers[100]!).revision,
    })
    const rerun = committed(await actor.run(rename('name 0'), SETTINGS, { requestId: ids[0]! }))
    expect(rerun.repeated).toBeFalsy()
    expect(rerun.revision).toBe(committed(answers[100]!).revision + 1)
  })

  it('forgets every remembered request id when the canvas is destroyed', async () => {
    const { canvasId, actor } = fresh()
    await actor.seed({ ...empty, frames: [frame(canvasId, 'gone')] }, whole)
    const requestId = randomUUID()
    const rename = { type: 'frame-meta' as const, frameId: 'gone', patch: { name: 'renamed' }, by: 'Ada' }
    committed(await actor.run(rename, SETTINGS, { requestId }))
    await actor.destroy()
    /* the id is not a repeat any more: the command runs, and finds no frame */
    expect(await actor.run(rename, SETTINGS, { requestId })).toMatchObject({ committed: false })
  })
})

/** A browser's socket on a canvas's actor, with `edit` answered by its error or its commit. */
async function openSocket(canvasId: string) {
  const actor = actors.CanvasActor.get(canvasId)
  const grant = await actors.CanvasActor.prepareWebsocket({
    actorId: canvasId,
    metadata: {
      by: { name: 'Ada', kind: 'user', color: '#f00' },
      readOnly: false,
      accessVersion: await actor.accessVersion(),
    },
  })
  const socket = new WebSocket(grant.websocketUrl)
  const messages: { type: string; requestId?: string; changes?: { committed?: { requestId?: string } } }[] = []
  let closedWith: number | undefined
  socket.on('message', (data) => messages.push(JSON.parse(socketText(data))))
  socket.on('error', () => {})
  socket.on('close', (code) => (closedWith = code))
  await new Promise<void>((resolve) => socket.once('open', () => resolve()))
  return {
    /** the close code the actor closed this socket with, if it has */
    closedWith: () => closedWith,
    async edit(frameId: string, patch: Partial<ActorFrame>) {
      const requestId = randomUUID()
      socket.send(JSON.stringify({ type: 'edit', frameId, patch, requestId }))
      for (let waited = 0; waited < 10_000; waited += 25) {
        const answer = messages.find(
          (message) =>
            (message.type === 'error' && message.requestId === requestId) ||
            message.changes?.committed?.requestId === requestId,
        )
        if (answer) return answer
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
      throw new Error('No answer to the edit')
    },
    close: () => socket.close(),
  }
}
