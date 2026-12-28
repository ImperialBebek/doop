// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Frame } from '../shared/types'
import { wireComponent } from '../shared/components'
import { blankComponent } from '../shared/framePipeline'
import { DEFAULT_FRAME_STATUSES } from '../shared/frameStatuses'
import { setFramesStatus } from '../src/lib/frameApproval'
import { resetLocalEdits } from '../src/lib/localEdits'
import {
  slotTextGesture,
  partFieldGesture,
  savePartStyles,
  discardProperty,
  partDraftKey,
  propertyGesture,
  saveProperty,
  saveInstanceChange,
} from '../src/lib/propertyEdits'
import { changeInstance, promptMakeComponent, removeComponent, renameComponent } from '../src/lib/components'
import { posthog } from '../src/lib/posthog'
import { useFrameSaves } from '../src/lib/frameSaves'
import * as frameBridge from '../src/lib/frameBridge'
import { api } from '../src/lib/api'
import { queueDrawingSave } from '../src/lib/drawing'
import { editorSession, openEditorSession } from '../src/lib/editorSession'
import { commitFrameEdit, commitVersionedFrame } from '../src/lib/frameMutations'
import { redo, trackSave, undo } from '../src/lib/history'
import { setFramesHidden } from '../src/lib/layerEdits'
import { useStore } from '../src/lib/store'
import { noteTheirSave, savedByOthersSince, watchFrameFlags } from '../src/lib/theirSaves'

vi.mock('../src/lib/posthog', () => ({ posthog: { capture: vi.fn() } }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function visit(canvasId: string) {
  const frame: Frame = {
    id: 'f',
    canvasId,
    name: 'Frame',
    x: 0,
    y: 0,
    width: 100,
    height: 100,
    html: '<p>Hi</p>',
    createdAt: 1,
    updatedAt: 1,
    updatedBy: 'Tester',
  }
  openEditorSession(canvasId)
  useStore.getState().setCanvas({ id: canvasId, name: canvasId, frames: [frame], createdAt: 1, updatedAt: 1 })
  useStore.setState({ notice: null })
  return frame
}

const live = () => useStore.getState().canvas!.frames[0]!
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.mocked(posthog.capture).mockClear()
  vi.spyOn(api, 'updateFrame').mockImplementation(async (_, patch) => ({ ...live(), ...patch }))
})

afterEach(() => {
  editorSession().dispose()
  resetLocalEdits()
  vi.restoreAllMocks()
})

const approved = DEFAULT_FRAME_STATUSES.find((status) => status.category === 'approved')!

it('ignores a late status reply and stops sending the batch after reopening the canvas', async () => {
  const frame = visit('same')
  const slow = deferred<Frame>()
  const save = vi.spyOn(api, 'setFrameStatus').mockReturnValue(slow.promise)
  const pending = setFramesStatus([frame, { ...frame, id: 'second' }], approved)
  visit('same')
  slow.resolve({ ...frame, updatedAt: 2 })
  await pending
  expect(live().updatedAt).toBe(1)
  expect(save).toHaveBeenCalledTimes(1)
})

it('keeps a failed status change out of a later visit’s notices', async () => {
  const frame = visit('first')
  const slow = deferred<Frame>()
  vi.spyOn(api, 'setFrameStatus').mockReturnValueOnce(slow.promise)
  const pending = setFramesStatus([frame], approved)
  visit('second')
  slow.reject(new Error('Offline'))
  await pending
  expect(useStore.getState().notice).toBeNull()
})

it('waits for the entire status batch before undoing in the submitting visit', async () => {
  const frame = visit('same')
  commitFrameEdit(frame.id, frame, { x: 12 })
  await tick()
  const slow = deferred<Frame>()
  const save = vi.spyOn(api, 'setFrameStatus').mockResolvedValueOnce(frame).mockReturnValueOnce(slow.promise)
  const second = { ...frame, id: 'second' }
  const pending = setFramesStatus([frame, second], approved)
  const undoing = undo()
  await tick()
  expect(save).toHaveBeenCalledTimes(2)
  expect(live().x).toBe(12)
  slow.resolve(second)
  await Promise.all([pending, undoing])
  expect(live().x).toBe(0)
})

it('can undo on another canvas while an earlier save and undo are stalled', async () => {
  visit('first')
  const slow = deferred<void>()
  trackSave(slow.promise)
  const pending = undo()
  await tick()
  const second = visit('second')
  commitFrameEdit(second.id, second, { x: 12 })
  await undo()
  expect(live().x).toBe(0)
  slow.resolve()
  await pending
  await redo()
  expect(live().x).toBe(12)
})

it('does not roll back a later visit when undo fails after navigation', async () => {
  const first = visit('same')
  commitFrameEdit(first.id, first, { x: 10 })
  const slow = deferred<Frame>()
  vi.mocked(api.updateFrame).mockReturnValueOnce(slow.promise)
  const pending = undo()
  await tick()
  expect(api.updateFrame).toHaveBeenCalledTimes(2)
  const next = visit('same')
  commitFrameEdit(next.id, next, { x: 20 })
  slow.reject(new Error('Offline'))
  await pending
  expect(live().x).toBe(20)
  await undo()
  expect(live().x).toBe(0)
})

it('finishes submitted drawings without blocking or editing another canvas', async () => {
  const first = visit('same')
  const slow = deferred<void>()
  const blocked = queueDrawingSave('same', () => slow.promise, 'old')
  const queued = queueDrawingSave(
    'same',
    async (session) => {
      await commitVersionedFrame(first, { x: 17 }, session)
      throw new Error('Old failure')
    },
    'old',
  )
  visit('other')
  const draw = vi.fn(async () => {})
  await queueDrawingSave('other', draw, 'new')
  expect(draw).toHaveBeenCalledOnce()
  expect(api.updateFrame).not.toHaveBeenCalled()
  slow.resolve()
  await Promise.all([blocked, queued])
  await undo()
  expect(api.updateFrame).toHaveBeenCalledTimes(1)
  expect(live().x).toBe(0)
  expect(useStore.getState().notice).toBeNull()
})

it('releases flag observations on disposal while a toggle is still pending', async () => {
  const first = visit('same')
  const old = editorSession()
  const slow = deferred<Frame>()
  vi.mocked(api.updateFrame).mockReturnValueOnce(slow.promise)
  setFramesHidden([first], true)
  const watcher = watchFrameFlags(first.id)
  noteTheirSave({ ...first, hidden: true, updatedAt: 2 })
  expect(watcher.between(1, 3)?.hidden).toBe(true)
  const next = visit('same')
  expect(savedByOthersSince(next.id, 1)).toBe(false)
  const current = watchFrameFlags(next.id)
  old.dispose()
  noteTheirSave({ ...next, hidden: true, updatedAt: 3 })
  expect(watcher.between(1, 4)).toBeUndefined()
  expect(current.between(1, 4)?.hidden).toBe(true)
  slow.reject(new Error('Offline'))
  await tick()
  expect(useStore.getState().notice).toBeNull()
  current.stop()
})

it('orders drawings across a revisit without waiting for them on unrelated undo', async () => {
  visit('same')
  const slow = deferred<void>()
  const order: string[] = []
  const first = queueDrawingSave('same', () => slow.promise, 'first')
  const second = queueDrawingSave(
    'same',
    async () => {
      order.push('second')
    },
    'second',
  )
  const frame = visit('same')
  commitFrameEdit(frame.id, frame, { x: 10 })
  await undo()
  expect(live().x).toBe(0)
  const third = queueDrawingSave(
    'same',
    async () => {
      order.push('third')
    },
    'third',
  )
  await tick()
  const early = [...order]
  slow.resolve()
  await Promise.all([first, second, third])
  expect(early).toEqual([])
  expect(order).toEqual(['second', 'third'])
})

it('tracks component commands without names, markup or unchanged renames', async () => {
  const frame = visit('a')
  const component = wireComponent(blankComponent(() => 'abc123', { name: 'P', by: 'Tester' }))
  vi.spyOn(api, 'createComponent').mockResolvedValue({ component, frames: [], converted: [] })
  vi.spyOn(api, 'updateComponent').mockResolvedValue({
    component: { ...component, name: 'Caption' },
    impact: { instances: 0, frames: [], approvals_affected: 0 },
  })
  vi.spyOn(api, 'deleteComponent').mockResolvedValue({
    deleted: component.name,
    component_id: component.id,
    instances_kept: 0,
    frames: 0,
  })
  promptMakeComponent(frame, 'p')
  await renameComponent(component, ' P ')
  await renameComponent(component, 'Caption')
  await removeComponent(component)
  expect(vi.mocked(posthog.capture).mock.calls).toEqual([
    ['component_interacted', { action: 'create' }],
    ['component_interacted', { action: 'rename' }],
    ['component_interacted', { action: 'delete' }],
  ])
})

const change = { instanceId: 'abc123', props: { label: 'New' } }
type InstanceReply = Awaited<ReturnType<typeof api.changeInstances>>

it('serializes instance edits per frame and uses the acknowledged markup as the next undo baseline', async () => {
  const frame = visit('a')
  const other = { ...frame, id: 'other' }
  useStore.getState().upsertFrame(other)
  const slow = deferred<InstanceReply>()
  const first = { ...frame, html: '<p>One</p>', updatedAt: 2 }
  const second = { ...frame, html: '<p>Two</p>', updatedAt: 3 }
  const save = vi
    .spyOn(api, 'changeInstances')
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce({ frame: other, missing: [] })
    .mockResolvedValueOnce({ frame: second, missing: [] })
  const one = changeInstance(frame, change)
  const two = changeInstance(frame, { ...change, props: { label: 'Two' } })
  expect(vi.mocked(posthog.capture).mock.calls).toEqual([
    ['component_interacted', { action: 'edit_property' }],
    ['component_interacted', { action: 'edit_property' }],
  ])
  await changeInstance(other, change)
  expect(save.mock.calls.map(([id]) => id)).toEqual(['f', 'other'])
  expect(editorSession().saves.size).toBe(2)
  expect(useFrameSaves.getState().pending[frame.id]).toBe(2)
  slow.resolve({ frame: first, missing: [] })
  await Promise.all([one, two])
  expect(save.mock.calls.map(([id]) => id)).toEqual(['f', 'other', 'f'])
  expect(live().html).toBe(second.html)
  expect(editorSession().history.undo).toMatchObject([
    { before: { html: frame.html }, after: { html: first.html } },
    { before: { html: first.html }, after: { html: second.html } },
  ])
  expect(editorSession().instanceEdits.size).toBe(0)
  expect(useFrameSaves.getState().pending[frame.id]).toBeUndefined()
})

it.each(['success', 'failure'])(
  'drops queued instance edits and ignores late %s after reopening the same canvas',
  async (result) => {
    const before = visit('same')
    const slow = deferred<InstanceReply>()
    const save = vi.spyOn(api, 'changeInstances').mockReturnValue(slow.promise)
    const first = changeInstance(before, change)
    const queued = changeInstance(before, change)
    const after = visit('same')
    if (result === 'success') slow.resolve({ frame: { ...before, html: 'old visit', updatedAt: 5 }, missing: [] })
    else slow.reject(new Error('old visit'))
    await Promise.all([first, queued])
    expect(save).toHaveBeenCalledTimes(1)
    expect(live().html).toBe(after.html)
    expect(editorSession().history.undo).toHaveLength(0)
    expect(useStore.getState().notice).toBeNull()
  },
)

it.each(['deleted', 'newer', 'draft', 'missing'])(
  'does not adopt a stale instance result after a %s frame or target',
  async (reason) => {
    const before = visit('same')
    const slow = deferred<InstanceReply>()
    vi.spyOn(api, 'changeInstances').mockReturnValue(slow.promise)
    const pending = changeInstance(before, change)
    if (reason === 'deleted') useStore.getState().removeFrame(before.id)
    if (reason === 'newer') useStore.getState().upsertFrame({ ...before, html: 'newer', updatedAt: 4 })
    if (reason === 'draft') useStore.getState().patchFrameLocal(before.id, { html: 'local' })
    const snapshot = live()
    slow.resolve({
      frame: { ...before, html: 'late', updatedAt: 3 },
      missing: reason === 'missing' ? [change.instanceId] : [],
    })
    await pending
    expect(live()).toEqual(snapshot)
    expect(editorSession().history.undo).toHaveLength(0)
  },
)

it('checks for an intervening collaborator before sending the next queued instance edit', async () => {
  const before = visit('same')
  const slow = deferred<InstanceReply>()
  const save = vi.spyOn(api, 'changeInstances').mockReturnValue(slow.promise)
  const pending = changeInstance(before, change)
  const queued = changeInstance(before, change)
  const theirs = { ...before, html: 'other writer', updatedAt: 2 }
  useStore.getState().upsertFrame(theirs)
  noteTheirSave(theirs)
  slow.resolve({ frame: { ...before, html: 'other writer + mine', updatedAt: 3 }, missing: [] })
  await Promise.all([pending, queued])
  expect(save).toHaveBeenCalledTimes(1)
  expect(live().html).toBe('other writer + mine')
  expect(editorSession().history.undo).toHaveLength(0)
})

it('accepts the full instance response after the actor announced its metadata first', async () => {
  const before = visit('same')
  const slow = deferred<InstanceReply>()
  vi.spyOn(api, 'changeInstances').mockReturnValue(slow.promise)
  const pending = changeInstance(before, change)
  const next = { ...before, updatedAt: 2, html: '<p>New</p>' }
  useStore.getState().upsertFrameMeta(next)
  expect(live().html).toBe(before.html)
  slow.resolve({ frame: next, missing: [] })
  await pending
  expect(live().html).toBe(next.html)
  expect(editorSession().history.undo).toHaveLength(1)
})

it('keeps a dirty HTML draft and checks a lock again after a queued instance edit', async () => {
  const before = visit('same')
  const slow = deferred<InstanceReply>()
  const save = vi.spyOn(api, 'changeInstances').mockReturnValue(slow.promise)
  editorSession().htmlDrafts.setState({ [before.id]: { state: 'dirty', html: 'draft' } })
  await changeInstance(before, change)
  expect(save).not.toHaveBeenCalled()
  editorSession().htmlDrafts.setState({}, true)
  const first = changeInstance(before, change)
  const second = changeInstance(before, change)
  slow.resolve({ frame: { ...before, locked: true, updatedAt: 2 }, missing: [] })
  await Promise.all([first, second])
  expect(save).toHaveBeenCalledTimes(1)
  expect(live().locked).toBe(true)
})

type PropertyReply = Awaited<ReturnType<typeof api.editProperty>>
function startLabel(frame: Frame, property = 'label') {
  return propertyGesture(frame, 'actor', 'button', 7, 'abc123', property, 'Old', 'Buy')
}

function patched(frame: Frame, baseVersion = frame.updatedAt): PropertyReply {
  const { html: _html, ...meta } = frame
  return {
    kind: 'committed',
    changed: true,
    version: 2,
    patch: {
      frame: { ...meta, updatedAt: 2 },
      reference: { before: 'old', after: 'new', baseVersion },
      digest: 'hash',
    },
  }
}

it('adopts verified property replies without requesting a second acknowledgement', async () => {
  const frame = visit('a')
  const save = vi.spyOn(api, 'editProperty').mockResolvedValueOnce(patched(frame))
  const renderer = vi.spyOn(editorSession().propertyRenderer, 'render').mockResolvedValue(['verified'])
  await startLabel(frame)('New')
  expect(save).toHaveBeenCalledOnce()
  expect(renderer.mock.calls[0]![0]).toMatchObject([
    { frameId: frame.id, source: frame.html, digest: 'hash', reference: { baseVersion: 1 } },
  ])
  expect(live()).toMatchObject({ updatedAt: 2, html: 'verified' })
  expect(editorSession().history.undo).toHaveLength(1)
})

it.each([0, 1])('recovers the original request once on a stale or unverified change (base %i)', async (base) => {
  const frame = visit('a')
  const save = vi
    .spyOn(api, 'editProperty')
    .mockResolvedValueOnce(patched(frame, base))
    .mockResolvedValueOnce({
      kind: 'repeated',
      changed: true,
      version: 2,
      frame: { ...frame, html: 'server', updatedAt: 2 },
    })
  const renderer = vi.spyOn(editorSession().propertyRenderer, 'render').mockResolvedValue([null])
  await startLabel(frame)('New')
  expect(renderer).toHaveBeenCalledTimes(base)
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[1]).toEqual([save.mock.calls[0]![0], true])
  expect(posthog.capture).toHaveBeenCalledExactlyOnceWith('component_interacted', { action: 'edit_property' })
  expect(live()).toMatchObject({ updatedAt: 2, html: 'server' })
  expect(editorSession().history.undo).toHaveLength(1)
})

it('drops queued and late property saves after the same canvas reopens', async () => {
  const frame = visit('a')
  const slow = deferred<PropertyReply>()
  const save = vi.spyOn(api, 'editProperty').mockReturnValue(slow.promise)
  const alreadyStarted = startLabel(frame)
  const first = startLabel(frame)('New')
  const another = startLabel(frame, 'hint')('More')
  visit('a')
  await alreadyStarted('Too late')
  slow.resolve({ kind: 'committed', changed: true, version: 2, frame: { ...frame, html: 'changed', updatedAt: 2 } })
  await Promise.all([first, another])
  expect(save).toHaveBeenCalledOnce()
  expect(save.mock.calls[0]![0]).toMatchObject({ requestId: expect.stringMatching(/^actor:/), revision: 7 })
  expect(live().html).toBe(frame.html)
  expect(editorSession().propertyDrafts.getState()).toEqual({})
  expect(editorSession().history.undo).toEqual([])
})

it('keeps a newer frame on a delayed reply and uses the receipt for undo', async () => {
  const frame = visit('a')
  const slow = deferred<PropertyReply>()
  const save = vi.spyOn(api, 'editProperty').mockReturnValueOnce(slow.promise)
  const pending = startLabel(frame)('New')
  const newer = { ...frame, updatedAt: 3, html: 'New and later changes' }
  useStore.getState().upsertFrame(newer)
  slow.resolve({ kind: 'repeated', changed: true, version: 2, frame: { ...frame, updatedAt: 2, html: 'New' } })
  await pending
  expect(live()).toMatchObject(newer)
  save.mockResolvedValueOnce({
    kind: 'committed',
    changed: true,
    version: 4,
    frame: { ...newer, updatedAt: 4, html: 'Old and later changes' },
  })
  await undo()
  expect(save.mock.calls[1]![0]).toMatchObject({
    type: 'reverse-component-property',
    targetRequestId: save.mock.calls[0]![0].requestId,
  })
  expect(live().html).toBe('Old and later changes')
  expect(editorSession().history.redo).toHaveLength(1)
})

it('keeps the label draft through an unsaved source edit and retries with the original binding', async () => {
  const frame = visit('a')
  const save = vi.spyOn(api, 'editProperty').mockResolvedValue({ kind: 'committed', changed: false, version: 1 })
  const session = editorSession()
  session.htmlDrafts.setState({ f: { state: 'dirty', html: 'Local source' } })
  await startLabel(frame)('New')
  expect(save).not.toHaveBeenCalled()
  const draft = Object.values(session.propertyDrafts.getState())[0]!
  expect(draft).toMatchObject({
    state: 'retry',
    command: { expectedValue: 'Old', revision: 7, next: { kind: 'literal', value: 'New' } },
  })
  session.htmlDrafts.setState({ f: { state: 'saved' } })
  await saveProperty(draft.command)
  expect(save).toHaveBeenCalledWith(draft.command)
  expect(session.propertyDrafts.getState()).toEqual({})
  expect(session.history.undo).toEqual([])
})

it('retains the slot text draft and its original observation through a lock, retry and late edit', async () => {
  const frame = {
    ...visit('a'),
    html: '<div data-doop-instance="button" data-doop-id="abc123"><b data-doop-part="hint">Hint</b></div>',
  }
  useStore.getState().upsertFrame(frame)
  const start = () =>
    slotTextGesture(frame, 'server', {
      componentId: 'button',
      revision: 1,
      instanceId: 'abc123',
      part: 'hint',
      slotName: 'hint',
      expectedText: 'Hint',
    })
  const write = start()
  const run = vi.spyOn(api, 'editProperty').mockResolvedValue({
    kind: 'committed',
    changed: true,
    version: 3,
    frame: { ...frame, updatedAt: 3, html: frame.html.replace('Hint', 'Changed') },
  })
  const lock = { ...frame, html: frame.html.replace('<b ', '<b data-doop-locked="" '), updatedAt: 2 }
  useStore.getState().upsertFrame(lock)
  await write('Changed')
  expect(run).not.toHaveBeenCalled()
  const session = editorSession()
  const draft = session.propertyDrafts.getState()[partDraftKey(frame.id, 'abc123', 'hint', 'text')]!
  expect(draft).toMatchObject({
    state: 'retry',
    command: {
      type: 'set-component-slot-text',
      expectedText: 'Hint',
      baseVersion: frame.updatedAt,
      next: 'Changed',
    },
  })
  useStore.getState().upsertFrame({ ...frame, updatedAt: 2 })
  await saveProperty(draft.command)
  expect(run).toHaveBeenCalledWith(draft.command)
  expect(session.propertyDrafts.getState()).toEqual({})
  expect(session.history.undo.at(-1)).toMatchObject({ part: 'hint', targetRequestId: draft.command.requestId })
  useStore.getState().upsertFrame({ ...lock, updatedAt: 4 })
  await undo()
  expect(run).toHaveBeenCalledOnce()
  expect(session.history.undo).toHaveLength(1)
  const late = start()
  visit('a')
  await late('Too late')
  expect(run).toHaveBeenCalledOnce()
})

it('retains the part field draft and its original observation through a lock, retry and late edit', async () => {
  const frame = {
    ...visit('a'),
    html: '<div data-doop-instance="button" data-doop-id="abc123"><b data-doop-part="hint">Hint</b></div>',
  }
  useStore.getState().upsertFrame(frame)
  const start = () =>
    partFieldGesture(frame, 'server', {
      componentId: 'button',
      revision: 1,
      instanceId: 'abc123',
      part: 'hint',
      field: 'text',
      expected: { kind: 'inherit' },
      expectedValue: 'Hint',
    })
  const write = start()
  const run = vi.spyOn(api, 'editProperty').mockResolvedValue({
    kind: 'committed',
    changed: true,
    version: 3,
    frame: { ...frame, updatedAt: 3, html: frame.html.replace('Hint', 'Changed') },
  })
  const lock = { ...frame, html: frame.html.replace('<b ', '<b data-doop-locked="" '), updatedAt: 2 }
  useStore.getState().upsertFrame(lock)
  await write({ kind: 'literal', value: 'Changed' })
  expect(run).not.toHaveBeenCalled()
  const session = editorSession()
  const draft = session.propertyDrafts.getState()[partDraftKey(frame.id, 'abc123', 'hint', 'text')]!
  expect(draft).toMatchObject({
    state: 'retry',
    command: {
      type: 'set-component-part-field',
      expectedValue: 'Hint',
      baseVersion: frame.updatedAt,
      next: { kind: 'literal', value: 'Changed' },
    },
  })
  useStore.getState().upsertFrame({ ...frame, updatedAt: 2 })
  await saveProperty(draft.command)
  expect(run).toHaveBeenCalledWith(draft.command)
  expect(session.propertyDrafts.getState()).toEqual({})
  expect(session.history.undo.at(-1)).toMatchObject({ part: 'hint', targetRequestId: draft.command.requestId })
  useStore.getState().upsertFrame({ ...lock, updatedAt: 4 })
  await undo()
  expect(run).toHaveBeenCalledOnce()
  expect(session.history.undo).toHaveLength(1)
  const late = start()
  visit('a')
  await late({ kind: 'literal', value: 'Too late' })
  expect(run).toHaveBeenCalledOnce()
})

it.each([false, true])('queues detach behind another save and guards a changed target (%s)', async (changed) => {
  const frame = {
    ...visit('a'),
    html: '<button data-doop-instance="button" data-doop-id="abc123">Old</button><button data-doop-instance="button" data-doop-id="def456">Keep</button>',
  }
  useStore.getState().upsertFrame(frame)
  const slow = deferred<PropertyReply>()
  const save = vi
    .spyOn(api, 'editProperty')
    .mockReturnValueOnce(slow.promise)
    .mockImplementationOnce(async () => {
      useStore.getState().upsertFrame({ ...live(), updatedAt: 3 })
      throw new Error('lost reply')
    })
    .mockResolvedValueOnce({ kind: 'repeated', version: 3, changed: true })
  const first = propertyGesture(frame, 'server', 'button', 7, 'abc123', 'label', 'Old', 'Buy')('New')
  const second = saveInstanceChange(frame, 'server', {
    type: 'detach-component-instance',
    componentId: 'button',
    revision: 7,
    instanceId: 'def456',
  })
  expect(save).toHaveBeenCalledOnce()
  const html = frame.html.replace('Old', 'New').replace('Keep', changed ? 'Theirs' : 'Keep')
  slow.resolve({ kind: 'committed', changed: true, version: 2, frame: { ...frame, html, updatedAt: 2 } })
  await Promise.all([first, second])
  if (changed) {
    expect(save).toHaveBeenCalledOnce()
    expect(live().html).toBe(html)
    return
  }
  expect(save).toHaveBeenCalledTimes(3)
  expect(save.mock.calls[1]![0]).toMatchObject({ type: 'detach-component-instance', baseVersion: 2 })
  expect(save.mock.calls[2]![0]).toEqual(save.mock.calls[1]![0])
})

it.each(['reset', 'detach'])(
  'rechecks descendant locks on %s undo and redo, keeping each blocked entry for retry',
  async (operation) => {
    const frame = visit('a')
    const html = (label: string) =>
      `<div data-doop-instance="button" data-doop-id="abc123"><span><b>${label}</b></span></div>`
    const before = { ...frame, html: html('Pinned') }
    const detached = operation === 'detach'
    const after = {
      ...frame,
      html: detached
        ? before.html.replace('data-doop-instance="button"', 'data-doop-detached-from="button.7"')
        : html('Default'),
      updatedAt: 2,
    }
    const reply = (frame: Frame): PropertyReply => ({
      kind: 'committed',
      changed: true,
      version: frame.updatedAt,
      frame,
    })
    const save = vi
      .spyOn(api, 'editProperty')
      .mockResolvedValueOnce(reply(after))
      .mockResolvedValueOnce(reply({ ...before, updatedAt: 5 }))
      .mockResolvedValueOnce(reply({ ...after, updatedAt: 8 }))
    useStore.getState().upsertFrame(before)
    await saveInstanceChange(before, 'server', {
      instanceId: 'abc123',
      componentId: 'button',
      revision: 7,
      ...(detached
        ? { type: 'detach-component-instance' as const }
        : { expectedInstance: '{"props":{"label":"Pinned"}}' }),
    })
    expect(live()).toMatchObject(after)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const [step, calls, stack] of [
      [undo, 1, 'undo'],
      [redo, 2, 'redo'],
    ] as const) {
      const current = live()
      const locked = {
        ...current,
        updatedAt: current.updatedAt + 1,
        html: current.html.replace('<b>', '<b data-doop-locked="">'),
      }
      useStore.getState().upsertFrame(locked)
      await step()
      expect(save).toHaveBeenCalledTimes(calls)
      expect(live()).toEqual(locked)
      expect(editorSession().history[stack]).toMatchObject([{ type: 'property', part: null }])
      expect(error).toHaveBeenLastCalledWith(stack + ' failed', expect.any(Error))
      useStore.getState().upsertFrame({ ...current, updatedAt: current.updatedAt + 2 })
      await step()
      expect(save).toHaveBeenCalledTimes(calls + 1)
      expect(live().html).toBe(stack === 'undo' ? before.html : after.html)
    }
    expect(vi.mocked(posthog.capture).mock.calls.filter(([event]) => event === 'component_interacted')).toEqual([
      ['component_interacted', { action: detached ? 'detach' : 'reset_overrides' }],
    ])
  },
)

it('preserves descendant drafts and leaves a newer selection alone while a reset finishes', async () => {
  const frame = {
    ...visit('a'),
    html: '<div data-doop-instance="owner" data-doop-id="ghi789"><span data-doop-instance="old" data-doop-id="abc123"><b data-doop-instance="badge" data-doop-id="def456">Old</b></span></div><p>Other</p>',
  }
  useStore.getState().upsertFrame(frame)
  const pick = (selector: string) => useStore.getState().setSelectedElement({ frameId: frame.id, selector })
  pick('body:nth-of-type(1) > div:nth-of-type(1) > span:nth-of-type(1)')
  const session = editorSession()
  const slow = deferred<PropertyReply>()
  const save = vi.spyOn(api, 'editProperty').mockReturnValue(slow.promise)
  const reset = () =>
    saveInstanceChange(frame, 'server', {
      instanceId: 'abc123',
      componentId: 'old',
      revision: 1,
      parent: { instanceId: 'ghi789', componentId: 'owner', revision: 1, part: 'child' },
      expectedInstance: '{}',
    })
  session.htmlDrafts.setState({ f: { state: 'dirty', html: 'Unsaved' } })
  await propertyGesture(frame, 'server', 'badge', 1, 'def456', 'label', 'Old', 'Buy')('Draft')
  session.htmlDrafts.setState({}, true)
  await reset()
  expect(save).not.toHaveBeenCalled()
  expect(Object.values(session.propertyDrafts.getState())[0]?.command).toMatchObject({
    next: { kind: 'literal', value: 'Draft' },
  })
  session.propertyDrafts.setState({}, true)
  const pending = reset()
  expect(save).toHaveBeenCalledTimes(1)
  pick('body:nth-of-type(1) > p:nth-of-type(1)')
  const selection = useStore.getState().selectedElement
  slow.resolve({
    kind: 'committed',
    changed: true,
    version: 2,
    frame: {
      ...frame,
      updatedAt: 2,
      html: frame.html.replace(/<span.*<\/span>/, '<span data-doop-instance="old" data-doop-id="abc123">New</span>'),
    },
  })
  await pending
  expect(live().html).toContain('>New</span>')
  expect(useStore.getState().selectedElement).toEqual(selection)
})

it('preserves descendant drafts and leaves a newer selection alone while a swap finishes', async () => {
  const frame = {
    ...visit('a'),
    html: '<div data-doop-instance="owner" data-doop-id="ghi789"><span data-doop-instance="old" data-doop-id="abc123"><b data-doop-instance="badge" data-doop-id="def456">Old</b></span></div><p>Other</p>',
  }
  useStore.getState().upsertFrame(frame)
  const pick = (selector: string) => useStore.getState().setSelectedElement({ frameId: frame.id, selector })
  pick('body:nth-of-type(1) > div:nth-of-type(1) > span:nth-of-type(1)')
  const session = editorSession()
  const slow = deferred<PropertyReply>()
  const save = vi.spyOn(api, 'editProperty').mockReturnValue(slow.promise)
  const swap = () =>
    saveInstanceChange(frame, 'server', {
      instanceId: 'abc123',
      componentId: 'old',
      revision: 1,
      parent: { instanceId: 'ghi789', componentId: 'owner', revision: 1, part: 'child' },
      expectedInstance: '{}',
      replacement: { componentId: 'new', revision: 1 },
    })
  session.htmlDrafts.setState({ f: { state: 'dirty', html: 'Unsaved' } })
  await propertyGesture(frame, 'server', 'badge', 1, 'def456', 'label', 'Old', 'Buy')('Draft')
  session.htmlDrafts.setState({}, true)
  await swap()
  expect(save).not.toHaveBeenCalled()
  expect(Object.values(session.propertyDrafts.getState())[0]?.command).toMatchObject({
    next: { kind: 'literal', value: 'Draft' },
  })
  session.propertyDrafts.setState({}, true)
  const pending = swap()
  expect(save).toHaveBeenCalledTimes(1)
  pick('body:nth-of-type(1) > p:nth-of-type(1)')
  const selection = useStore.getState().selectedElement
  slow.resolve({
    kind: 'committed',
    changed: true,
    version: 2,
    frame: {
      ...frame,
      updatedAt: 2,
      html: frame.html.replace(/<span.*<\/span>/, '<em data-doop-instance="new" data-doop-id="abc123">New</em>'),
    },
  })
  await pending
  expect(live().html).toContain('>New</em>')
  expect(useStore.getState().selectedElement).toEqual(selection)
})

it('follows the same instance when actor HTML arrives before the swap reply', async () => {
  const frame = {
    ...visit('a'),
    html: '<main data-doop-instance="owner" data-doop-id="ghi789"><span data-doop-instance="old" data-doop-id="abc123">Old</span></main>',
  }
  useStore.getState().upsertFrame(frame)
  const selector = 'body:nth-of-type(1) > main:nth-of-type(1) > span:nth-of-type(1)'
  useStore.getState().setSelectedElement({ frameId: frame.id, selector })
  const slow = deferred<PropertyReply>()
  vi.spyOn(api, 'editProperty').mockReturnValue(slow.promise)
  const pending = saveInstanceChange(frame, 'actor', {
    instanceId: 'abc123',
    componentId: 'old',
    revision: 1,
    parent: { instanceId: 'ghi789', componentId: 'owner', revision: 1, part: 'child' },
    expectedInstance: '{}',
    replacement: { componentId: 'new', revision: 1 },
  })
  // Another edit changes the path before the swap changes the root tag.
  const moved = { ...frame, updatedAt: 2, html: frame.html.replace('<span ', '<span>Neighbor</span><span ') }
  useStore.getState().adoptActorFrames([moved])
  expect(useStore.getState().selectedElement?.selector).toBe(
    selector.replace('span:nth-of-type(1)', 'span:nth-of-type(2)'),
  )
  const updated = {
    ...moved,
    updatedAt: 3,
    html: moved.html.replace(
      /<span data-doop-instance.*<\/span>/,
      '<em data-doop-instance="new" data-doop-id="abc123">New</em>',
    ),
  }
  useStore.getState().adoptActorFrames([updated])
  const picked = { frameId: frame.id, selector: selector.replace('span', 'em') }
  expect(useStore.getState().selectedElement).toEqual(picked)
  slow.resolve({ kind: 'committed', changed: true, version: 3, frame: updated })
  await pending
  expect(useStore.getState().selectedElement).toEqual(picked)
  expect(posthog.capture).toHaveBeenCalledExactlyOnceWith('component_interacted', { action: 'swap_instance' })
})

it('recovers a committed reset receipt before the queued property draft can run', async () => {
  const frame = { ...visit('a'), html: '<button data-doop-instance="button" data-doop-id="abc123">Pinned</button>' }
  useStore.getState().upsertFrame(frame)
  const lost = deferred<PropertyReply>()
  const save = vi
    .spyOn(api, 'editProperty')
    .mockReturnValueOnce(lost.promise)
    .mockResolvedValueOnce({ kind: 'repeated', version: 2, changed: true })
    .mockResolvedValueOnce({ kind: 'committed', version: 3, changed: true })
  const pending = saveInstanceChange(frame, 'server', {
    instanceId: 'abc123',
    componentId: 'button',
    revision: 1,
    expectedInstance: '{"props":{"label":"Pinned"}}',
  })
  const current = { ...frame, updatedAt: 2, html: frame.html.replace('Pinned', 'Buy') }
  useStore.getState().upsertFrame(current)
  const next = propertyGesture(current, 'server', 'button', 1, 'abc123', 'label', undefined, 'Buy')('Next')
  expect(save).toHaveBeenCalledTimes(1)
  // Replay should mark the edit when submitted, even while it waits behind the reset.
  expect(posthog.capture).toHaveBeenLastCalledWith('component_interacted', { action: 'edit_property' })
  lost.reject(new TypeError('Reply lost'))
  await Promise.all([pending, next])
  expect(save).toHaveBeenCalledTimes(3)
  expect(save.mock.calls[1]![0]).toEqual(save.mock.calls[0]![0])
  expect(save.mock.calls[2]![0].type).toBe('set-component-property')
  expect(vi.mocked(posthog.capture).mock.calls).toEqual([
    ['component_interacted', { action: 'reset_overrides' }],
    ['component_interacted', { action: 'edit_property' }],
  ])
  expect(editorSession().history.undo).toMatchObject([
    { type: 'property', part: null, targetRequestId: save.mock.calls[0]![0].requestId },
    { type: 'property', targetRequestId: save.mock.calls[2]![0].requestId },
  ])
  expect(editorSession().propertyDrafts.getState()).toEqual({})
})
it('rechecks a missing CSS priority before sending, then freezes it for receipt recovery', async () => {
  const frame = {
    ...visit('a'),
    html: '<div data-doop-instance="button" data-doop-id="abc123"><b data-doop-part="hint">Hint</b></div>',
  }
  useStore.getState().upsertFrame(frame)
  const probe = vi
    .spyOn(frameBridge, 'requestFrame')
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ type: 'doop:style-priority-result', important: true })
  const save = vi
    .spyOn(api, 'editProperty')
    .mockRejectedValueOnce(new Error('lost reply'))
    .mockResolvedValue({ kind: 'repeated', changed: true, version: 2, frame: { ...frame, updatedAt: 2 } })
  const field = { style: 'display' }
  const write = partFieldGesture(frame, 'server', {
    componentId: 'button',
    revision: 1,
    instanceId: 'abc123',
    part: 'hint',
    field,
    expected: { kind: 'inherit' },
    expectedValue: null,
  })
  const priority = { selector: 'b', fallback: null }
  await write({ kind: 'literal', value: 'block' }, priority)
  expect(save).not.toHaveBeenCalled()
  const session = editorSession()
  const draft = session.propertyDrafts.getState()[partDraftKey(frame.id, 'abc123', 'hint', field)]!
  expect(draft).toMatchObject({ state: 'retry', priority })
  await saveProperty(draft.command, draft.priority)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(save).toHaveBeenCalledTimes(2)
  expect(save.mock.calls[0]![0]).toMatchObject({
    requestId: draft.command.requestId,
    next: { kind: 'literal', value: 'block !important' },
  })
  expect(save.mock.calls[1]![0]).toEqual(save.mock.calls[0]![0])
  expect(session.propertyDrafts.getState()).toEqual({})
  expect(session.history.undo).toHaveLength(1)
})

it('keeps multi-layer drafts together, freezes individual priorities and rechecks every lock on undo and redo', async () => {
  const frame = {
    ...visit('a'),
    html: '<div data-doop-instance="button" data-doop-id="abc123"><b data-doop-part="hint">A</b></div><div data-doop-instance="button" data-doop-id="def456"><i data-doop-part="hint">B</i></div>',
  }
  useStore.getState().upsertFrame(frame)
  const session = editorSession()
  const field = { style: 'display' }
  const ids = ['abc123', 'def456']
  const keys = ids.map((id) => partDraftKey(frame.id, id, 'hint', field))
  const write = (value: string) =>
    savePartStyles(
      frame,
      'server',
      ids.map((instanceId, i) => ({
        target: {
          instanceId,
          componentId: 'button',
          revision: 1,
          part: 'hint',
          field,
          expected: { kind: 'inherit' },
          expectedValue: null,
        },
        next: { kind: 'literal', value },
        priority: { selector: i ? 'i' : 'b', fallback: null },
      })),
    )
  const probe = vi
    .spyOn(frameBridge, 'requestFrame')
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ type: 'doop:style-priority-result', important: false })
  const save = vi.spyOn(api, 'editProperty')
  await write('block')
  expect(save).not.toHaveBeenCalled()
  for (const key of keys) expect(session.propertyDrafts.getState()[key]).toMatchObject({ state: 'retry', group: keys })
  discardProperty(keys[1]!)
  expect(session.propertyDrafts.getState()).toEqual({})
  probe
    .mockResolvedValueOnce({ type: 'doop:style-priority-result', important: true })
    .mockResolvedValueOnce({ type: 'doop:style-priority-result', important: false })
  save
    .mockRejectedValueOnce(new Error('lost'))
    .mockRejectedValueOnce(new Error('lost'))
    .mockRejectedValueOnce(new Error('lost'))
  await write('block')
  const retry = session.propertyDrafts.getState()[keys[1]!]!
  expect(retry.state).toBe('retry')
  expect(save).toHaveBeenCalledTimes(3)
  const sent = save.mock.calls[0]![0]
  expect(sent).toMatchObject({
    type: 'edit-component-batch',
    changes: [
      { instanceId: ids[0], next: { kind: 'literal', value: 'block !important' } },
      { instanceId: ids[1], next: { kind: 'literal', value: 'block' } },
    ],
  })
  save.mockResolvedValue({ kind: 'repeated', changed: true, version: 2, frame: { ...frame, updatedAt: 2 } })
  await saveProperty(retry.command, retry.priority)
  expect(save.mock.calls[3]![0]).toEqual(sent)
  expect(probe).toHaveBeenCalledTimes(4)
  expect(session.propertyDrafts.getState()).toEqual({})
  expect(session.history.undo).toMatchObject([
    { targetRequestId: sent.requestId, others: [{ instanceId: ids[1], part: 'hint' }] },
  ])
  vi.spyOn(console, 'error').mockImplementation(() => {})
  for (const [step, count] of [
    [undo, 4],
    [redo, 5],
  ] as const) {
    const current = live()
    useStore.getState().upsertFrame({
      ...current,
      updatedAt: current.updatedAt + 1,
      html: frame.html.replace('<i ', '<i data-doop-locked="" '),
    })
    await step()
    expect(save).toHaveBeenCalledTimes(count)
    useStore.getState().upsertFrame({ ...current, updatedAt: current.updatedAt + 2 })
    await step()
    expect(save).toHaveBeenCalledTimes(count + 1)
  }
})
