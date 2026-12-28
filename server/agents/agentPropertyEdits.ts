import { createHash } from 'node:crypto'
import { z } from 'zod'
import { ComponentError } from '../../shared/componentCommands.ts'
import { propertyRequest } from '../../shared/componentPropertyCommand.ts'
import type { Actor, Frame } from '../../shared/types.ts'
import { runPropertyWrite } from '../canvas/canvasWrites.ts'
import { htmlLoaded } from '../canvas/frames/frameHtml.ts'
import {
  batchSize,
  childSwap,
  instanceDetach,
  instanceReset,
  overrideEdit,
  partEdit,
  partReset,
  propertyEdit,
  slotEdit,
  slotOwnerReset,
  type ownerBinding,
} from '../canvas/components/instanceInspection.ts'
import { store } from '../canvas/store.ts'

function commandOwner({ instance_id, component_id, revision, part, slot_name }: z.infer<typeof ownerBinding>) {
  return {
    instanceId: instance_id,
    componentId: component_id,
    revision,
    part,
    ...(slot_name && { slotName: slot_name }),
  }
}

const single = z.union([
  z.strictObject({ instance_id: z.string(), instance_detach: instanceDetach }),
  z.strictObject({ instance_id: z.string(), override_edit: overrideEdit }),
  z.strictObject({ instance_id: z.string(), slot_owner_reset: slotOwnerReset }),
  z.strictObject({ instance_id: z.string(), property_edit: propertyEdit }),
  z.strictObject({ instance_id: z.string(), slot_edit: slotEdit }),
  z.strictObject({ instance_id: z.string(), part_edit: partEdit }),
  z.strictObject({ instance_id: z.string(), part_reset: partReset }),
  z.strictObject({ instance_id: z.string(), instance_reset: instanceReset }),
  z.strictObject({ instance_id: z.string(), child_swap: childSwap }),
])

function agentEdit(entry: z.infer<typeof single>) {
  if ('override_edit' in entry) {
    const { binding, parts } = entry.override_edit
    return {
      binding: { ...binding, parent: undefined },
      change: { type: 'edit-component-overrides', changes: { definitions: binding.definitions, parts } },
    }
  }
  if ('slot_owner_reset' in entry)
    return { binding: { ...entry.slot_owner_reset, parent: undefined }, change: { type: 'reset-component-slot-owner' } }
  if ('instance_detach' in entry)
    return { binding: { ...entry.instance_detach, parent: undefined }, change: { type: 'detach-component-instance' } }
  if ('child_swap' in entry) {
    const binding = entry.child_swap
    const { component_id, revision } = binding.replacement
    return {
      binding,
      change: {
        type: 'swap-component-child',
        expectedInstance: binding.overrides_json,
        replacement: { componentId: component_id, revision },
      },
    }
  }
  if ('instance_reset' in entry) {
    const binding = entry.instance_reset
    return { binding, change: { type: 'reset-component-instance', expectedInstance: binding.overrides_json } }
  }
  if ('slot_edit' in entry) {
    const { binding, next } = entry.slot_edit
    return {
      binding: { ...binding, parent: undefined },
      change: {
        type: 'set-component-slot-text',
        part: binding.part,
        slotName: binding.slot,
        expectedText: binding.value,
        next,
      },
    }
  }
  if ('part_edit' in entry) {
    const { binding, next } = entry.part_edit
    return {
      binding,
      change: {
        type: 'set-component-part-field',
        part: binding.part,
        field: binding.field,
        expected: binding.assignment,
        expectedValue: binding.value,
        next,
      },
    }
  }
  if ('part_reset' in entry) {
    const binding = entry.part_reset
    return { binding, change: { type: 'reset-component-part', part: binding.part, expectedPart: binding.override } }
  }
  const { binding, next } = entry.property_edit
  return {
    binding,
    change: {
      type: 'set-component-property',
      property: binding.property,
      expected: binding.assignment === null ? { kind: 'inherit' } : { kind: 'literal', value: binding.assignment },
      expectedValue: binding.value,
      next: next === null ? { kind: 'inherit' } : { kind: 'literal', value: next },
    },
  }
}

function observedChange(entry: z.infer<typeof single>, canvasId: string, frameId: string) {
  const { binding: b, change } = agentEdit(entry)
  if (b.canvas_id !== canvasId || b.frame_id !== frameId || entry.instance_id !== b.instance_id)
    throw new ComponentError('The binding does not belong to this canvas, frame and instance.')
  return {
    requestId: b.request_id,
    baseVersion: b.version,
    change: {
      instanceId: b.instance_id,
      ...(b.parent
        ? {
            parent: {
              ...commandOwner(b.parent),
              ...(b.parent.through ? { through: b.parent.through.map(commandOwner) } : {}),
            },
          }
        : {}),
      componentId: b.component_id,
      revision: b.revision,
      ...change,
    },
  }
}

// Bind a batch retry to the same set of inspection IDs and the earliest
// expiry, separately from any single edit. Changing the order or contents
// with these IDs hits the same receipt and fails its normal digest check.
function batchCommand(frame: Frame, principal: string, observed: ReturnType<typeof observedChange>[]) {
  const { id: frameId, canvasId } = frame
  const writer = store.getCanvas(canvasId)?.frameStore ?? 'server'
  const ids = new Set<string>()
  for (const { requestId, baseVersion, change } of observed) {
    if (ids.has(requestId))
      throw new ComponentError('Use each binding only once. Send one guarded operation alone per entry.')
    ids.add(requestId)
    const request = propertyRequest(writer, canvasId, principal, {
      canvasId,
      frameId,
      requestId,
      baseVersion,
      ...change,
    })
    if (request.kind !== 'request' || request.check())
      throw new ComponentError('Guarded edit refused. Inspect each instance again before editing.')
  }
  const keys = [...ids].sort()
  const timestamp = keys[0]!.split(':')[1]
  const digest = createHash('sha256').update(JSON.stringify(keys)).digest('hex')
  return {
    type: 'edit-component-batch',
    canvasId,
    frameId,
    requestId: writer + ':' + timestamp + ':batch_' + digest,
    baseVersion: Math.max(...observed.map((item) => item.baseVersion)),
    changes: observed.map((item) => item.change),
  }
}

// The loader and dispatcher must agree even on a mixed batch: any
// guarded entry sends the whole list through strict command validation.
export function hasGuardedEdit(entries: unknown) {
  return (
    Array.isArray(entries) &&
    entries.some(
      (entry: unknown) =>
        !!entry &&
        typeof entry === 'object' &&
        ('property_edit' in entry ||
          'slot_edit' in entry ||
          'part_edit' in entry ||
          'part_reset' in entry ||
          'instance_detach' in entry ||
          'slot_owner_reset' in entry ||
          'override_edit' in entry ||
          'instance_reset' in entry ||
          'child_swap' in entry),
    )
  )
}

const guardedEntries = z.array(single).min(1).max(batchSize)

/** The binding is an observation, never authority. The owning writer resolves
 * it again and checks identity, revision, assignment and effective value. */
export async function editAgentProperty(
  canvasId: string,
  frameId: string,
  entries: unknown[],
  actor: Actor,
  principal?: string,
) {
  const parsed = guardedEntries.safeParse(entries)
  if (!parsed.success)
    throw new ComponentError(
      'Send up to 20 distinct fields with one guarded operation alone in each entry. Do not mix guarded and ordinary edits.',
    )
  if (!principal) throw new ComponentError('A guarded edit requires an authenticated account.')
  const frame = store.getFrame(frameId)
  if (frame?.canvasId !== canvasId)
    throw new ComponentError('The binding does not belong to this canvas, frame and instance.')
  if (!htmlLoaded(frame)) throw new ComponentError('Read the frame again before editing this instance.')
  if (
    parsed.data.length > 1 &&
    parsed.data.some((entry) => 'instance_detach' in entry || 'slot_owner_reset' in entry || 'override_edit' in entry)
  )
    throw new ComponentError(
      'Send instance_detach, override_edit or slot_owner_reset alone. Inspect the frame again after the change.',
    )
  const observed = parsed.data.map((entry) => observedChange(entry, canvasId, frameId))
  const first = observed[0]!
  const command =
    observed.length === 1
      ? { canvasId, frameId, requestId: first.requestId, baseVersion: first.baseVersion, ...first.change }
      : batchCommand(frame, principal, observed)
  const result = await runPropertyWrite(frame, command, actor, principal)
  if (result.kind === 'pending')
    throw new ComponentError('Save pending. Retry this exact edit with the original bindings in the same order.')
  if (result.kind !== 'committed' && result.kind !== 'repeated')
    throw new ComponentError(
      'Guarded edit refused. ' +
        ('reason' in result ? result.reason : 'The target changed.') +
        ' Inspect the instance again before editing.',
    )
  return {
    data: {
      ok: true,
      changed: result.changed,
      version: result.version,
      request_id: command.requestId,
      repeated: result.kind === 'repeated',
    },
    // After a lost response the retry may be this run's first acknowledgement.
    propertyRequestId: command.requestId,
    frames: result.changed ? [frame] : [],
  }
}
