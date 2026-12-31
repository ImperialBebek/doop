import { nanoid } from 'nanoid'
import { definitionVersions, type WireComponentDef } from '../../shared/components'
import type { PropertyCommand } from '../../shared/componentPropertyCommand'
import { elementIdSelector } from '../../shared/elementId'
import { elementPath } from '../../shared/elementPath'
import type { Frame } from '../../shared/types'
import { actorHtmlCurrent, noteRoomHtml } from './actorReads'
import { api, ApiError } from './api'
import { trackComponentInteraction } from './componentEvents'
import { requestFrame } from './frameBridge'
import { editorSession, type StylePriority } from './editorSession'
import { push } from './history/push'
import type { Command } from './history/entries'
import { t } from './i18n'
import { queueInstanceEdit } from './instanceEdits'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { readDocument, rootPartKey } from './layers'
import { isLayerLocked } from './layerTargets'
import { hasLocalEdit } from './localEdits'
import { frameHtmlReady } from './pages'
import { loadFramePages } from './ws'
import { canEditOpenCanvas, useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { savedByOthersSince } from './theirSaves'

type SetProperty = Extract<PropertyCommand, { type: 'set-component-property' }>
type EditOverrides = Extract<PropertyCommand, { type: 'edit-component-overrides' }>
type SetSlotText = Extract<PropertyCommand, { type: 'set-component-slot-text' }>
type SetPartField = Extract<PropertyCommand, { type: 'set-component-part-field' }>
type Writer = 'server' | 'actor'
const requestId = (writer: Writer) => writer + ':' + Date.now() + ':' + nanoid()
export const draftKey = (frameId: string, instanceId: string, property: string) =>
  JSON.stringify([frameId, instanceId, property])

export const partDraftKey = (frameId: string, instanceId: string, part: string, field: SetPartField['field']) =>
  JSON.stringify([frameId, instanceId, part, field])

export const slotDraftKey = (frameId: string, instanceId: string, part: string) =>
  JSON.stringify([frameId, instanceId, part, 'slot-html'])

// The first keystroke fixes which contents can be replaced. Never fill a
// source editor with the expanded DOM of linked children.
export function draftSlotHtml(
  frame: Frame,
  writer: Writer,
  defs: WireComponentDef[],
  def: WireComponentDef,
  instanceId: string,
  part: string,
  html: string,
) {
  const drafts = editorSession().propertyDrafts
  const key = slotDraftKey(frame.id, instanceId, part)
  const held = drafts.getState()[key]
  if (held && (held.state !== 'editing' || held.command.type !== 'edit-component-overrides')) return
  const original = held?.command.type === 'edit-component-overrides' ? held.command : undefined
  const command: EditOverrides = {
    type: 'edit-component-overrides',
    canvasId: frame.canvasId,
    frameId: frame.id,
    instanceId,
    componentId: original?.componentId ?? def.id,
    revision: original?.revision ?? def.rev,
    baseVersion: original?.baseVersion ?? frame.updatedAt,
    requestId: original?.requestId ?? requestId(writer),
    changes: {
      definitions: original?.changes.definitions ?? definitionVersions(defs),
      parts: { [part]: { slot: html } },
    },
  }
  drafts.setState({ [key]: { command, state: 'editing' } })
}

export function slotTextGesture(
  frame: Frame,
  writer: Writer,
  target: Pick<SetSlotText, 'componentId' | 'instanceId' | 'revision' | 'slotName' | 'part' | 'expectedText'>,
) {
  const session = editorSession()
  const base = { canvasId: frame.canvasId, frameId: frame.id, baseVersion: frame.updatedAt, ...target }
  return (next: string) => {
    if (session.disposed) return
    return saveProperty({ ...base, type: 'set-component-slot-text', requestId: requestId(writer), next })
  }
}

export function partFieldGesture(
  frame: Frame,
  writer: Writer,
  target: Pick<
    SetPartField,
    'componentId' | 'revision' | 'instanceId' | 'parent' | 'part' | 'field' | 'expected' | 'expectedValue'
  >,
) {
  const session = editorSession()
  const base = { canvasId: frame.canvasId, frameId: frame.id, baseVersion: frame.updatedAt, ...target }
  return (next: SetPartField['next'], priority?: StylePriority) => {
    if (session.disposed) return
    return saveProperty({ ...base, type: 'set-component-part-field', requestId: requestId(writer), next }, priority)
  }
}

/** Capture the original assignment and binding when editing starts. A new
 * render of the inspector during the gesture must not change either. */
export function propertyGesture(
  frame: Frame,
  writer: Writer,
  componentId: string,
  revision: number,
  instanceId: string,
  property: string,
  value: string | undefined,
  fallback: string | null,
  parent?: SetProperty['parent'],
) {
  const session = editorSession()
  const base = {
    canvasId: frame.canvasId,
    frameId: frame.id,
    baseVersion: frame.updatedAt,
    instanceId,
    componentId,
    revision,
    property,
    ...(parent ? { parent } : {}),
  }
  return (next: string | null) => {
    if (session.disposed) return
    return saveProperty({
      ...base,
      type: 'set-component-property',
      requestId: requestId(writer),
      expected: value === undefined ? { kind: 'inherit' } : { kind: 'literal', value },
      expectedValue: value ?? fallback,
      // Only the explicit reset action restores inheritance.
      next: next === null ? { kind: 'inherit' } : { kind: 'literal', value: next },
    })
  }
}

function transient(error: unknown) {
  return !(error instanceof ApiError) || error.status >= 500 || error.body?.kind === 'pending' || error.status === 429
}

/** Check the actual part on every attempt, including undo after a move.
 * A nested instance can reuse the same part key in its own template. */
function editablePartOrInstance(
  frame: Frame,
  instanceId: string,
  part: string | null,
  attempt: number,
  ownRequest?: string,
) {
  const root = readDocument(frame.html).querySelector(elementIdSelector(instanceId))
  if (!root) return false
  if (part === null) {
    if (root.querySelector(`[${DOOP_ATTR.locked}]`)) return false
    // Block existing drafts before submitting. A later queued draft waits
    // on us, so it must not prevent recovery of an already committed receipt.
    if (attempt > 0) return true
    return !Object.values(editorSession().propertyDrafts.getState()).some(
      ({ command }) =>
        command.requestId !== ownRequest &&
        command.frameId === frame.id &&
        (command.instanceId === instanceId || root.querySelector(elementIdSelector(command.instanceId))),
    )
  }
  const def = useStore.getState().canvas?.components?.find((d) => d.id === root.getAttribute(DOOP_ATTR.instance))
  if (def && rootPartKey(def) === part) return !root.closest('[' + DOOP_ATTR.locked + ']')
  const matches = [...root.querySelectorAll(`[${DOOP_ATTR.part}]`)].filter(
    (el) => el.getAttribute(DOOP_ATTR.part) === part && el.closest(`[${DOOP_ATTR.instance}]`) === root,
  )
  return matches.length === 1 && !matches[0]!.closest(`[${DOOP_ATTR.locked}]`)
}

/** Layer selectors include the tag name. Keep a single selected root on
 * its instance after a tag-changing swap, including undo and redo. Never
 * move a newer selection made while the command was in flight. */
function followInstance(frame: Frame | undefined, instanceId: string) {
  const { selectedElement: selected, selectedElements } = useStore.getState()
  if (!frame || !selected || selected.frameId !== frame.id || selectedElements.length !== 1) return
  const selector = elementIdSelector(instanceId)
  const root = readDocument(frame.html).querySelector(selector)
  if (!root || elementPath(root) !== selected.selector) return
  // Actor HTML may arrive before HTTP. Move the selector as soon as the
  // markup changes, before the frame drops a now-missing positional pick.
  let html = frame.html
  let tracked = selected
  return useStore.subscribe((state) => {
    if (state.selectedElement !== tracked || state.selectedElements.length !== 1 || state.canvas?.id !== frame.canvasId)
      return
    const updated = state.canvas.frames.find((item) => item.id === frame.id)
    if (!updated || updated.html === html) return
    html = updated.html
    const node = readDocument(html).querySelector(selector)
    if (!node) return
    const path = elementPath(node)
    if (tracked.selector === path) return
    tracked = { frameId: frame.id, selector: path }
    state.setSelectedElement(tracked)
  })
}

function send(
  command: PropertyCommand,
  instanceId: string,
  current: () => Frame | undefined,
  part?: string | null,
  others?: Command<'property'>['others'],
) {
  const stop = part === null ? followInstance(current(), instanceId) : undefined
  return dispatch(command, instanceId, current, part, others).finally(stop)
}

/** The room may win the race. Only adopt the matching version, and only
 * into the initiating visit. The receipt is still safe for targeted undo
 * when a collaborator has moved the document forward since. */
async function dispatch(
  command: PropertyCommand,
  instanceId: string,
  current: () => Frame | undefined,
  part?: string | null,
  others?: Command<'property'>['others'],
) {
  const session = editorSession()
  const { frameId, canvasId } = command
  for (let attempt = 0; ; attempt++) {
    // A remote metadata echo can arrive between typing and Enter. Recheck
    // locks against its document, preserving the command's captured values.
    const state = useStore.getState()
    if (
      state.pendingFrames[frameId] &&
      !state.streams[frameId] &&
      !hasLocalEdit(frameId) &&
      session.htmlDrafts.getState()[frameId]?.state !== 'dirty'
    )
      await loadFramePages([frameId])
    const frame = current()
    if (
      !frame ||
      frame.canvasId !== canvasId ||
      !canEditOpenCanvas(useStore.getState()) ||
      !frameHtmlReady(useStore.getState(), frameId) ||
      !actorHtmlCurrent(frame) ||
      hasLocalEdit(frameId) ||
      isLayerLocked(frame, elementIdSelector(instanceId)) ||
      (part !== undefined && !editablePartOrInstance(frame, instanceId, part, attempt, command.requestId)) ||
      others?.some(
        (target) =>
          isLayerLocked(frame, elementIdSelector(target.instanceId)) ||
          !editablePartOrInstance(frame, target.instanceId, target.part, attempt),
      ) ||
      session.htmlDrafts.getState()[frameId]?.state === 'dirty'
    ) {
      throw new Error(t('components.changeFailed'))
    }
    try {
      const result = await api.editProperty(command)
      let next = result.frame
      if (result.patch && current()) {
        const { frame: meta, reference, digest } = result.patch
        if (
          meta.id === frameId &&
          meta.canvasId === canvasId &&
          meta.updatedAt === result.version &&
          reference.baseVersion === frame.updatedAt
        ) {
          const [html] = await session.propertyRenderer.render(
            [{ frameId, source: frame.html, reference, digest }],
            useStore.getState().canvas?.components ?? [],
            new AbortController().signal,
          )
          if (html != null) next = { ...meta, html }
        }
        // Same request ID retrieves the saved receipt and matching full frame
        // without committing twice, including when the worker is unavailable.
        if (!next && current()) next = (await api.editProperty(command, true)).frame
      }
      const held = current()
      if (
        held &&
        next &&
        next.id === frameId &&
        next.canvasId === canvasId &&
        next.updatedAt === result.version &&
        held.updatedAt <= result.version &&
        (held.updatedAt !== result.version || (held.rendered ?? 0) <= (next.rendered ?? 0)) &&
        !hasLocalEdit(frameId) &&
        session.htmlDrafts.getState()[frameId]?.state !== 'dirty' &&
        (held.updatedAt < result.version || !actorHtmlCurrent(held))
      ) {
        noteRoomHtml(next)
        useStore.getState().upsertFrame(next, { theirs: savedByOthersSince(frameId, frame.updatedAt) })
      }
      return result.changed
    } catch (error) {
      if (!current() || attempt >= 2 || !transient(error)) throw error
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)))
    }
  }
}

/** Whether an instance's edit made here is still on its way, so that this frame does not show it yet. */
export function savingProperties(frameId: string) {
  return Object.values(editorSession().propertyDrafts.getState()).some(
    ({ command, state }) => state === 'saving' && command.frameId === frameId,
  )
}

type Pending = { command: SetProperty | SetPartField | SetSlotText | EditOverrides; priority?: StylePriority }

function fieldKey({ command }: Pending) {
  const { frameId, instanceId } = command
  if (command.type === 'edit-component-overrides')
    return slotDraftKey(frameId, instanceId, Object.keys(command.changes.parts)[0]!)
  return 'property' in command
    ? draftKey(frameId, instanceId, command.property)
    : partDraftKey(frameId, instanceId, command.part, 'field' in command ? command.field : 'text')
}

export function discardProperty(key: string) {
  const { propertyDrafts } = editorSession()
  const rest = { ...propertyDrafts.getState() }
  for (const member of rest[key]?.group ?? [key]) delete rest[member]
  propertyDrafts.setState(rest, true)
}

export function saveProperty(command: Pending['command'], priority?: StylePriority) {
  const drafts = editorSession().propertyDrafts.getState()
  const group = drafts[fieldKey({ command })]?.group
  if (!group) return saveFields([{ command, priority }])
  // A retry from any member replays the whole batch in its original order.
  if (group.some((key) => drafts[key]?.command.requestId !== command.requestId)) return
  return saveFields(group.map((key) => drafts[key]!))
}

export function savePartStyles(
  frame: Frame,
  writer: Writer,
  entries: { target: Parameters<typeof partFieldGesture>[2]; priority?: StylePriority; next: SetPartField['next'] }[],
) {
  const session = editorSession()
  const base = { canvasId: frame.canvasId, frameId: frame.id, baseVersion: frame.updatedAt }
  if (session.disposed || !entries.length) return
  const id = requestId(writer)
  return saveFields(
    entries.map(({ target, priority, next }) => ({
      command: {
        ...base,
        ...target,
        type: 'set-component-part-field',
        requestId: id,
        next,
      },
      priority,
    })),
  )
}

async function resolvePriority({ command, priority }: Pending): Promise<Pending> {
  if (!priority || !('field' in command) || command.field === 'text' || command.next.kind !== 'literal')
    return { command }
  const value = command.next.value
  const result = await requestFrame(command.frameId, 'doop:style-priority', {
    selector: priority.selector,
    instanceId: command.instanceId,
    part: command.part,
    name: command.field.style,
    value,
  })
  if (typeof result?.important !== 'boolean') throw new Error(t('components.changeFailed'))
  const css = result.important ? value + ' !important' : value
  return {
    command: { ...command, next: css === priority.fallback ? { kind: 'inherit' } : { kind: 'literal', value: css } },
  }
}

function saveFields(items: Pending[]) {
  const session = editorSession()
  const drafts = session.propertyDrafts
  const keys = items.map(fieldKey)
  const { canvasId, frameId, instanceId, requestId, baseVersion } = items[0]!.command
  if (
    keys.some((key) => {
      const held = drafts.getState()[key]
      return held && (held.state === 'saving' || held.command.requestId !== requestId)
    })
  )
    return
  const group = items.length > 1 ? keys : undefined
  function mark(state: 'saving' | 'retry' | 'conflict') {
    drafts.setState(
      Object.fromEntries(
        items.map(({ command, priority }, index) => [keys[index]!, { command, priority, group, state }]),
      ),
    )
  }
  trackComponentInteraction('edit_property')
  mark('saving')
  return queueInstanceEdit({ canvasId, id: frameId }, async (current) => {
    try {
      // Resolve each element's stylesheet priority before sending anything.
      // Freeze the resulting commands across all subsequent receipt retries.
      if (items.some((item) => item.priority)) items = await Promise.all(items.map(resolvePriority))
      if (session.disposed) return
      const first = items[0]!.command
      const part = first.type === 'edit-component-overrides' ? null : 'part' in first ? first.part : undefined
      const others = group
        ? items.slice(1).map(({ command }) => {
            if (!('field' in command)) throw new Error(t('components.changeFailed'))
            return { instanceId: command.instanceId, part: command.part }
          })
        : undefined
      const command: PropertyCommand = group
        ? {
            type: 'edit-component-batch',
            canvasId,
            frameId,
            requestId,
            baseVersion,
            changes: items.map(({ command }) => {
              if (command.type === 'edit-component-overrides') throw new Error(t('components.changeFailed'))
              const { canvasId: _canvas, frameId: _frame, requestId: _id, baseVersion: _version, ...change } = command
              return change
            }),
          }
        : first
      const changed = await send(command, instanceId, current, part, others)
      if (session.disposed) return
      discardProperty(keys[0]!)
      if (changed && current())
        push({
          type: 'property',
          canvasId,
          frameId,
          instanceId,
          ...(part !== undefined ? { part } : {}),
          ...(others ? { others } : {}),
          targetRequestId: requestId,
        })
    } catch (error) {
      if (!session.disposed) mark(transient(error) ? 'retry' : 'conflict')
      const says = t('components.changeFailed')
      tellEditFailed(says, { error, frameId, canvasId, says, shown: !session.disposed })
    }
  })
}

type OuterChange = Extract<PropertyCommand, { type: 'detach-component-instance' | 'reset-component-slot-owner' }>
type ResetInstance = Extract<PropertyCommand, { type: 'reset-component-instance' }>

type SwapChild = Extract<PropertyCommand, { type: 'swap-component-child' }>

export function saveInstanceChange(
  frame: Frame,
  writer: Writer,
  target:
    | Pick<OuterChange, 'type' | 'instanceId' | 'componentId' | 'revision'>
    | Pick<ResetInstance, 'instanceId' | 'componentId' | 'revision' | 'parent' | 'expectedInstance'>
    | Pick<SwapChild, 'instanceId' | 'componentId' | 'revision' | 'parent' | 'expectedInstance' | 'replacement'>,
) {
  const { canvasId, id: frameId } = frame
  const { instanceId } = target
  const part = null
  if ('replacement' in target) trackComponentInteraction('swap_instance')
  else if ('type' in target && target.type === 'detach-component-instance') trackComponentInteraction('detach')
  else trackComponentInteraction('reset_overrides')
  return queueInstanceEdit(frame, async (current) => {
    try {
      const ready = current()
      if (!ready) return
      // A queued structural edit can follow unrelated writes, but never
      // inherit a newer edit of the subtree the user chose to change.
      if ('type' in target && ready.updatedAt !== frame.updatedAt) {
        const selector = elementIdSelector(instanceId)
        const before = readDocument(frame.html).querySelector(selector)
        if (!before || before.outerHTML !== readDocument(ready.html).querySelector(selector)?.outerHTML)
          throw new Error(t('components.changeFailed'))
      }
      const base = {
        canvasId,
        frameId,
        requestId: requestId(writer),
        baseVersion: 'type' in target ? ready.updatedAt : frame.updatedAt,
      }
      const command: OuterChange | ResetInstance | SwapChild =
        'type' in target
          ? { ...base, ...target }
          : 'replacement' in target
            ? { ...base, ...target, type: 'swap-component-child' }
            : { ...base, ...target, type: 'reset-component-instance' }
      const changed = await send(command, instanceId, current, part)
      if (changed && current())
        push({ type: 'property', canvasId, frameId, instanceId, part, targetRequestId: command.requestId })
    } catch (error) {
      const says = t('components.changeFailed')
      tellEditFailed(says, { error, frameId, canvasId, says, shown: !!current() })
    }
  })
}

/** Reverse only this request. Keep a failed attempt's ID on the original
 * entry so retrying an undo after a lost response cannot undo twice. */
export async function reverseProperty(entry: Command<'property'>): Promise<Command<'property'> | null> {
  const { canvasId, frameId, instanceId, targetRequestId, part, others } = entry
  const writer = targetRequestId.startsWith('actor:') ? 'actor' : 'server'
  const id = (entry.requestId ??= requestId(writer))
  let applied = false
  await queueInstanceEdit({ canvasId, id: frameId }, async (current) => {
    try {
      applied = await send(
        { type: 'reverse-component-property', canvasId, frameId, requestId: id, targetRequestId },
        instanceId,
        current,
        part,
        others,
      )
    } catch (error) {
      const shown = !!current()
      if (shown && transient(error)) throw new Error(t('components.changeFailed'), { cause: error })
      const says = t('components.propertyChanged')
      tellEditFailed(says, { error, frameId, canvasId, says, shown })
    }
  })
  return applied
    ? {
        type: 'property',
        canvasId,
        frameId,
        instanceId,
        ...(part !== undefined ? { part } : {}),
        ...(others ? { others } : {}),
        targetRequestId: id,
      }
    : null
}
