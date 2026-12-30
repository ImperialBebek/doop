import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect } from 'vitest'
import { z } from 'zod'

const listed = z.array(z.looseObject({ instance_id: z.string(), component_id: z.string() }))
const inspected = z.looseObject({
  binding: z.looseObject({
    instance_id: z.string(),
    component_id: z.string(),
    request_id: z.string(),
    revision: z.number(),
    replacement: z.looseObject({ revision: z.number() }).optional(),
    parent: z.looseObject({ revision: z.number() }).optional(),
  }),
})

export const agentEmblem = { name: 'Emblem', html: '<strong data-doop-prop="label">Inner</strong>' }

export const agentSeal = {
  name: 'Seal',
  css: 'em { color: var(--seal-ink, black) }',
  html: '<span><em data-doop-part="caption" data-doop-prop="label">Replacement</em><doop-use component="Emblem" data-doop-part="stamp"></doop-use></span>',
}

export function agentUse(seal: string) {
  return `<doop-use component="Controls" label="Before" overrides='{"hint":{"text":"Custom"},"mark":{"swap":"${seal}","use":{"parts":{"caption":{"style":{"color":"blue"}}}}},"title":{"style":{"color":"red"}}}'><template slot="note"><b>My note</b><doop-use component="Emblem"></doop-use><doop-use component="Emblem" label="Neighbor"></doop-use></template></doop-use>`
}

export function legacyDetachSample(seal: string) {
  return (
    '<main>' +
    agentUse(seal)
      .replace('label="Before"', 'label="Keep this"')
      .replace('"text":"Custom"', '"text":"Custom","attrs":{"title":"mine"}') +
    '</main>'
  )
}

export const agentControls = {
  name: 'Controls',
  html: '<a data-doop-prop="href:url" href="/old?x=1&amp;y=2"><b data-doop-part="title" data-doop-prop="label">Hi</b><span data-doop-part="hint">Hint</span><i data-doop-if="visible">Star</i><img data-doop-prop="art"><doop-use component="Emblem" label="Configured"></doop-use><doop-use data-doop-part="mark" component="Emblem"></doop-use><small data-doop-slot="note">Default</small><small data-doop-part="message" data-doop-slot="message">Hello</small></a>',
  props: [{ name: 'tone', type: 'enum', options: ['solid', 'ghost'], default: 'solid' }],
}

const edits = [
  ['url', '/new?a=3&b=4', '/old?x=1&y=2'],
  ['art', '/art.png', null],
  ['tone', 'ghost', 'solid'],
  ['visible', 'false', 'true'],
] as const
// Two slot replacements, two batches, seventeen property edits and resets,
// three field writes and resets, one nested edit, two swaps and a pair per exposed field.
export const agentEditCount = 2 + 2 + 17 + 3 + 1 + 2 + 2 * edits.length

export function agentEditedSource(source: string) {
  const hint = '&quot;hint&quot;:{&quot;text&quot;:&quot;Custom&quot;},'
  const caption = '&quot;parts&quot;:{&quot;caption&quot;:{&quot;style&quot;:{&quot;color&quot;:&quot;blue&quot;}}}'
  expect(source).toContain(hint)
  expect(source).toContain(caption)
  return source.replace('label="Before"', 'label="Agent"').replace(hint, '').replace(caption, '')
}

/** The same authenticated MCP calls against both frame owners. */
export async function exerciseAgentEdit(
  base: string,
  secret: string,
  canvasId: string,
  frameId: string,
  detachFrameId: string,
  resetFrameId: string,
) {
  const client = new McpClient({ name: 'instance-edits', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/mcp', base), {
      requestInit: { headers: { Authorization: 'Bearer ' + secret } },
    }),
  )
  try {
    async function call(name: string, args: Record<string, unknown>, fail = false, target = frameId) {
      const result = await client.callTool({
        name,
        arguments: { ...args, agent_name: 'Designer', frame_id: target },
      })
      const content = result.content as { text: string }[]
      expect(!!result.isError, content[0]?.text).toBe(fail)
      return content[0]!.text
    }
    function tools(target: string) {
      const get = (inspect_instances: object, fail = false) => call('get_frame', { inspect_instances }, fail, target)
      const list = async () => z.object({ instances: listed }).parse(JSON.parse(await get({}))).instances
      const read = async (options: object) => inspected.parse(JSON.parse(await get(options)))
      function write(instances: object[], fail?: false): Promise<Record<string, unknown>>
      function write(instances: object[], fail: true): Promise<string>
      async function write(instances: object[], fail = false) {
        const text = await call('update_instances', { canvas_id: canvasId, instances }, fail, target)
        return fail ? text : z.looseObject({}).parse(JSON.parse(text))
      }
      return { list, read, write, get }
    }
    // The Seal is supplied by a nested swap, not the Controls template.
    const preview = await client.callTool({
      name: 'get_tokens',
      arguments: { canvas_id: canvasId, impact_of: '--seal-ink' },
    })
    const resultText = (preview.content as { text: string }[])[0]!.text
    expect(preview.isError, resultText).toBeFalsy()
    const previewData = z.object({ impact: z.object({ frames: z.array(z.unknown()) }) }).parse(JSON.parse(resultText))
    expect(previewData.impact.frames).toContainEqual(expect.objectContaining({ id: frameId }))
    const { read, list, write } = tools(frameId)
    const instances = await list()
    expect(instances).toHaveLength(6)
    const instance_id = instances[0]!.instance_id
    const inspect = () => read({ instance_id, property: 'label' })
    const { binding } = await inspect()
    expect(binding).toMatchObject({ assignment: 'Before', value: 'Before', instance_id, canvas_id: canvasId })
    const stale = (await inspect()).binding
    const change = { instance_id, property_edit: { binding, next: 'Agent' } }
    const inspectPart = async (part: string) => (await read({ instance_id, part })).binding
    const hint = await inspectPart('hint')
    const staleHint = await inspectPart('hint')
    expect(hint).toMatchObject({ instance_id, part: 'hint', override: { text: 'Custom' } })
    expect(await inspectPart('title')).toMatchObject({ override: { style: { color: 'red' } } })
    const inspectError = (options: object) =>
      call('get_frame', { inspect_instances: { instance_id, ...options } }, true)
    expect(await inspectError({ property: 'label', part: 'hint' })).toContain('either')
    expect(await inspectError({ part: 'mark' })).toContain('independent')
    const clear = { instance_id, part_reset: hint }
    expect(await write([{ ...clear, detach: true }], true)).toContain('alone')
    expect(await write([{ ...change, ...clear }], true)).toContain('alone')
    expect(await write([clear, clear], true)).toContain('alone')
    expect(await write([{ ...clear, part_reset: { ...hint, override: { text: 'Changed' } } }], true)).toContain(
      'refused',
    )
    const tone = await read({ instance_id, property: 'tone' })
    expect(tone).toMatchObject({ options: ['solid', 'ghost'], binding: { assignment: null, value: 'solid' } })
    const visible = await read({ instance_id, property: 'visible' })
    expect(visible.binding).toMatchObject({ assignment: null, value: 'true' })
    for (const invalid of [tone, visible]) {
      expect(
        await write([{ instance_id, property_edit: { binding: invalid.binding, next: 'unknown' } }], true),
      ).toContain('refused')
    }
    expect(await write([{ ...change, detach: true }], true)).toContain('alone')
    expect(await write([change, { instance_id, detach: true }], true)).toContain('alone')
    expect(await write([{ ...change, instance_id: instance_id === 'abcdef' ? 'xxxxxx' : 'abcdef' }], true)).toContain(
      'does not belong',
    )
    const child = instances[1]!
    expect(child).toMatchObject({ component: 'Emblem', parent_instance_id: instance_id })
    expect(child.part).toBeTypeOf('string')
    const observeChild = async () => (await read({ instance_id: child.instance_id, property: 'label' })).binding
    const inner = await observeChild()
    expect(inner).toMatchObject({
      instance_id: child.instance_id,
      value: 'Configured',
      assignment: null,
      parent: { instance_id, component_id: binding.component_id, revision: binding.revision, part: child.part },
    })
    const childChange = (binding: object, next: string | null) => [
      { instance_id: child.instance_id, property_edit: { binding, next } },
    ]
    for (const parent of [
      { ...inner.parent, revision: inner.parent!.revision + 1 },
      { ...inner.parent, part: 'wrong' },
    ])
      expect(await write(childChange({ ...inner, parent }, 'Wrong'), true)).toContain('refused')
    const staleChild = await observeChild()
    const savedChild = await write(childChange(inner, ''))
    expect(savedChild).toMatchObject({ changed: true, repeated: false, request_id: inner.request_id })
    expect(await write(childChange(inner, ''))).toEqual({ ...savedChild, repeated: true })
    expect(await write(childChange(staleChild, 'Stale'), true)).toContain('refused')
    expect((await inspect()).binding.value).toBe('Before')
    const replacement = instances[2]!
    expect(replacement).toMatchObject({ component: 'Seal', parent_instance_id: instance_id, part: 'mark' })
    const inspectSeal = async () => (await read({ instance_id: replacement.instance_id, property: 'label' })).binding
    const seal = await inspectSeal()
    expect(seal).toMatchObject({ assignment: null, value: 'Replacement', parent: { instance_id, part: 'mark' } })
    expect(seal.component_id).not.toBe(inner.component_id)
    const editSeal = (binding: object, next: string | null) => [
      { instance_id: replacement.instance_id, property_edit: { binding, next } },
    ]
    expect(await write(editSeal({ ...seal, component_id: inner.component_id }, 'Wrong'), true)).toContain('refused')
    const changed = await write(editSeal(seal, 'Local'))
    expect(changed).toMatchObject({ changed: true, repeated: false })
    expect(await write(editSeal(seal, 'Local'))).toEqual({ ...changed, repeated: true })
    const grandchild = instances[3]!
    expect(grandchild).toMatchObject({
      component: 'Emblem',
      parent_instance_id: replacement.instance_id,
      part: 'stamp',
    })
    const observeStamp = async () => (await read({ instance_id: grandchild.instance_id, property: 'label' })).binding
    const stamp = await observeStamp()
    const middle = {
      instance_id: replacement.instance_id,
      component_id: seal.component_id,
      revision: seal.revision,
      part: 'stamp',
    }
    expect(stamp).toMatchObject({ assignment: null, value: 'Inner', parent: { ...seal.parent, through: [middle] } })
    const editStamp = (binding: object, next: string | null) => [
      { instance_id: grandchild.instance_id, property_edit: { binding, next } },
    ]
    for (const through of [undefined, [{ ...middle, revision: 0 }], [{ ...middle, part: 'wrong' }]]) {
      const forged = { ...stamp, parent: { ...stamp.parent, through } }
      expect(await write(editStamp(forged, 'Stale'), true)).toContain('refused')
    }
    const stamped = await write(editStamp(stamp, 'Inside'))
    expect(stamped).toMatchObject({ changed: true, repeated: false })
    expect(await write(editStamp(stamp, 'Inside'))).toEqual({ ...stamped, repeated: true })
    expect(await observeStamp()).toMatchObject({ assignment: 'Inside', value: 'Inside' })
    const inSlot = instances[4]!
    const neighbor = instances[5]!
    for (const item of [inSlot, neighbor]) {
      expect(item).toMatchObject({
        component: 'Emblem',
        parent_instance_id: instance_id,
        slot_name: 'note',
      })
    }
    expect(inSlot.part).toBeTypeOf('string')
    expect(inSlot.part).toBe(neighbor.part)
    expect(inSlot.instance_id).not.toBe(neighbor.instance_id)
    const inspectSlot = async (instance_id: string) => (await read({ instance_id, property: 'label' })).binding
    const placed = await inspectSlot(inSlot.instance_id)
    expect(placed).toMatchObject({
      assignment: null,
      value: 'Inner',
      parent: { instance_id, part: inSlot.part, slot_name: 'note' },
    })
    const editSlot = (binding: object, next: string | null) => [
      { instance_id: inSlot.instance_id, property_edit: { binding, next } },
    ]
    const moved = { ...placed, parent: { ...placed.parent, slot_name: 'elsewhere' } }
    expect(await write(editSlot(moved, 'Wrong'), true)).toContain('refused')
    const placedEdit = await write(editSlot(placed, 'Local note'))
    expect(placedEdit).toMatchObject({ changed: true, repeated: false })
    expect(await write(editSlot(placed, 'Local note'))).toEqual({ ...placedEdit, repeated: true })
    const message = async () => read({ instance_id, slot: 'message' })
    const fillMessage = (binding: object, next: string) => ({ instance_id, slot_edit: { binding, next } })
    const first = await message()
    const staleMessage = (await message()).binding
    expect(first).toMatchObject({
      fallback: 'Hello',
      binding: { instance_id, slot: 'message', value: 'Hello' },
    })
    expect(first.binding.part).toBeTypeOf('string')
    expect(await inspectError({ slot: 'note' })).toContain('plain text')
    expect(await inspectError({ slot: 'message', property: 'label' })).toContain('either')
    expect(await write([fillMessage({ ...first.binding, part: inSlot.part }, 'Wrong')], true)).toContain('refused')
    const replacementText = ' <b>plain & safe</b> '
    const messageChange = fillMessage(first.binding, replacementText)
    expect(await write([{ ...messageChange, detach: true }], true)).toContain('alone')
    const savedMessage = await write([messageChange])
    expect(savedMessage).toMatchObject({ changed: true, repeated: false })
    expect(await write([messageChange])).toEqual({ ...savedMessage, repeated: true })
    expect(await write([fillMessage(staleMessage, 'Wrong')], true)).toContain('refused')
    const currentMessage = await message()
    expect(currentMessage.binding.value).toBe(replacementText)
    await write([fillMessage(currentMessage.binding, '')])
    const blankMessage = await message()
    expect(blankMessage.binding.value).toBe('')
    await write([fillMessage(blankMessage.binding, z.string().parse(blankMessage.fallback))])
    expect((await message()).binding.value).toBe('Hello')
    expect(await inspectSlot(inSlot.instance_id)).toMatchObject({ value: 'Local note' })
    // The original parent gesture rebases across all descendant assignments.
    const answer = await write([change])
    expect(answer).toMatchObject({ changed: true, repeated: false, request_id: binding.request_id })
    expect(await write([change])).toEqual({ ...answer, repeated: true })
    expect(await write([{ instance_id, property_edit: { binding: stale, next: 'Stale' } }], true)).toContain('refused')
    expect((await inspect()).binding.value).toBe('Agent')

    // The original part observation still applies after unrelated edits.
    const cleared = await write([clear])
    expect(cleared).toMatchObject({ changed: true, repeated: false, request_id: hint.request_id })
    expect(await write([clear])).toEqual({ ...cleared, repeated: true })
    expect(await write([{ instance_id, part_reset: staleHint }], true)).toContain('refused')
    expect(await inspectError({ part: 'hint' })).toContain('independent')
    expect(await inspectPart('title')).toMatchObject({ override: { style: { color: 'red' } } })
    expect((await inspect()).binding.value).toBe('Agent')
    const inspectOverrides = async () => (await read({ instance_id, edit_overrides: true })).binding
    const editOverrides = (binding: object, parts: object) => ({ instance_id, override_edit: { binding, parts } })
    const overrideBinding = await inspectOverrides()
    const staleBinding = await inspectOverrides()
    const parts = { message: { slot: '<b>Rich</b>' } }
    await write([editOverrides(overrideBinding, { ...parts, hint: { style: { color: 'red' } } })], true)
    expect(await write([editOverrides(overrideBinding, { title: null })], true)).toContain('refused')
    expect(await inspectPart('title')).toMatchObject({ override: { style: { color: 'red' } } })
    const replace = editOverrides(overrideBinding, parts)
    expect(await write([replace, clear], true)).toContain('alone')
    expect(await write([editOverrides({ ...overrideBinding, definitions: [] }, parts)], true)).toContain('refused')
    const rich = await write([replace])
    expect(rich).toMatchObject({ changed: true, repeated: false })
    expect(await write([replace])).toEqual({ ...rich, repeated: true })
    expect(await write([editOverrides(staleBinding, { message: null })], true)).toContain('refused')
    expect(await write([editOverrides(await inspectOverrides(), { message: null })])).toMatchObject({
      changed: true,
    })
    expect((await message()).binding.value).toBe('Hello')
    expect((await inspect()).binding.value).toBe('Agent')
    await write([{ instance_id, part_edit: { binding: hint, next: { kind: 'literal', value: 'Wrong' } } }], true)
    expect(await inspectError({ part: 'hint' })).toContain('independent')
    const field = async (part: string, key: 'text' | { style: string }, id = instance_id) =>
      (await read({ instance_id: id, part, field: key })).binding
    const setField = (binding: typeof hint, next: object) => ({
      instance_id: binding.instance_id,
      part_edit: { binding, next },
    })
    const literal = (value: string) => ({ kind: 'literal', value })
    const inherit = { kind: 'inherit' }
    expect(await inspectError({ field: 'text' })).toContain('part key')
    expect(await inspectError({ field: 'text', part: 'title' })).toContain('independent')
    expect(await inspectError({ field: 'text', part: 'hint', property: 'label' })).toContain('either')
    const text = await field('hint', 'text')
    const staleText = await field('hint', 'text')
    const padding = await field('hint', { style: 'padding' })
    expect(text).toMatchObject({ assignment: inherit, value: 'Hint' })
    expect(padding).toMatchObject({ assignment: inherit, value: null })
    const setText = setField(text, literal('A & B'))
    expect(await write([{ ...setText, detach: true }], true)).toContain('alone')
    expect(await write([setField({ ...text, value: 'Changed' }, literal('Wrong'))], true)).toContain('refused')
    expect(await write([setField(padding, literal('2px; color: pink'))], true)).toContain('refused')
    const bundle = [setText, setField(padding, literal('2px'))]
    expect(await write([setText, setField(staleText, literal('Wrong'))], true)).toContain('refused')
    expect(await write([setText, setField({ ...padding, value: '1px' }, literal('2px'))], true)).toContain('refused')
    expect(await field('hint', 'text')).toMatchObject({ assignment: inherit })
    const written = await write(bundle)
    expect(written).toMatchObject({ changed: true, repeated: false })
    expect(await write(bundle)).toEqual({ ...written, repeated: true })
    expect(await write([setField(staleText, literal('Stale'))], true)).toContain('refused')
    expect(await inspectPart('hint')).toMatchObject({ override: { text: 'A & B', style: { padding: '2px' } } })
    const changedText = await field('hint', 'text')
    expect(changedText).toMatchObject({ assignment: literal('A & B'), value: 'A & B' })
    const changedPadding = await field('hint', { style: 'padding' })
    expect(await write([setField(changedText, inherit)])).toMatchObject({ changed: true })
    expect(await write([setField(changedPadding, inherit)])).toMatchObject({ changed: true })
    expect(await inspectError({ part: 'hint' })).toContain('independent')
    const pinnedNote = await inspectSlot(inSlot.instance_id)
    expect(pinnedNote).toMatchObject({ assignment: 'Local note', value: 'Local note' })
    expect(await write(editSlot(pinnedNote, null))).toMatchObject({ changed: true, repeated: false })
    expect(await inspectSlot(inSlot.instance_id)).toMatchObject({ assignment: null, value: 'Inner' })
    expect(await inspectSlot(neighbor.instance_id)).toMatchObject({ assignment: 'Neighbor', value: 'Neighbor' })
    const caption = (await read({ instance_id: replacement.instance_id, part: 'caption' })).binding
    expect(caption).toMatchObject({ part: 'caption', override: { style: { color: 'blue' } }, parent: seal.parent })
    const resetCaption = { instance_id: replacement.instance_id, part_reset: caption }
    expect(await write([{ ...resetCaption, part_reset: { ...caption, parent: inner.parent } }], true)).toContain(
      'refused',
    )
    const unstyled = await write([resetCaption])
    expect(unstyled).toMatchObject({ changed: true, repeated: false })
    expect(await write([resetCaption])).toEqual({ ...unstyled, repeated: true })
    const edited = await inspectSeal()
    expect(edited).toMatchObject({ component_id: seal.component_id, assignment: 'Local', value: 'Local' })
    expect(await write(editSeal(edited, null))).toMatchObject({ changed: true, repeated: false })
    expect(await inspectSeal()).toMatchObject({
      component_id: seal.component_id,
      assignment: null,
      value: 'Replacement',
    })
    const pinnedStamp = await observeStamp()
    expect(pinnedStamp).toMatchObject({ assignment: 'Inside', parent: stamp.parent })
    expect(await write(editStamp(pinnedStamp, null))).toMatchObject({ changed: true, repeated: false })
    expect(await observeStamp()).toMatchObject({ assignment: null, value: 'Inner' })
    const blank = await observeChild()
    expect(blank).toMatchObject({ instance_id: child.instance_id, assignment: '', value: '', parent: inner.parent })
    expect(await write(childChange(blank, null))).toMatchObject({ changed: true, repeated: false })
    expect(await observeChild()).toMatchObject({ assignment: null, value: 'Configured' })
    expect((await inspect()).binding.value).toBe('Agent')

    // A whole reset includes descendant assignments. The selected instance
    // stays swapped, and its parent's unrelated edits must survive.
    expect(await inspectError({ reset_instance: true })).toContain('owns slots')
    expect(await inspectError({ reset_instance: true, part: 'title' })).toContain('either')
    const inspectReset = async () =>
      (await read({ instance_id: replacement.instance_id, reset_instance: true })).binding
    const resetSeal = (binding: object) => ({ instance_id: replacement.instance_id, instance_reset: binding })
    await write(editSeal(await inspectSeal(), 'Pinned'))
    const prior = await inspectReset()
    expect(prior).toMatchObject({ parent: seal.parent, overrides_json: '{"props":{"label":"Pinned"}}' })
    await write(editStamp(await observeStamp(), ''))
    expect(await write([resetSeal(prior)], true)).toContain('refused')
    const whole = await inspectReset()
    expect(whole.overrides_json).toBe('{"parts":{"stamp":{"use":{"props":{"label":""}}}},"props":{"label":"Pinned"}}')
    const reset = resetSeal(whole)
    expect(await write([{ ...reset, reset: true }], true)).toContain('alone')
    expect(await write([reset, change], true)).toContain('refused')
    expect(await write([resetSeal({ ...whole, overrides_json: '{}' })], true)).toContain('refused')
    expect(await write([resetSeal({ ...whole, parent: inner.parent })], true)).toContain('refused')
    const applied = await write([reset])
    expect(applied).toMatchObject({ changed: true, repeated: false, request_id: whole.request_id })
    expect(await write([reset])).toEqual({ ...applied, repeated: true })
    expect(await inspectSeal()).toMatchObject({
      component_id: seal.component_id,
      assignment: null,
      value: 'Replacement',
    })
    expect(await observeStamp()).toMatchObject({ assignment: null, value: 'Inner' })
    expect(await inspectReset()).toMatchObject({ overrides_json: '{}' })
    expect(await write([resetSeal(await inspectReset())])).toMatchObject({ changed: false })
    expect((await inspect()).binding.value).toBe('Agent')
    expect(await inspectSlot(neighbor.instance_id)).toMatchObject({ assignment: 'Neighbor' })

    // A swap cannot smuggle another edit alongside that request.
    await write([{ instance_id: replacement.instance_id, child_swap: seal, props: { label: 'Wrong' } }], true)
    expect(await inspectSeal()).toMatchObject({ component_id: seal.component_id, value: 'Replacement' })
    expect(await observeStamp()).toMatchObject({ assignment: null, value: 'Inner' })

    // Revert the mark to its template component, then swap it back.
    const markId = replacement.instance_id
    const inspectSwap = async (swap_to: string) => (await read({ instance_id: markId, swap_to })).binding
    const swap = (child_swap: object) => ({ instance_id: markId, child_swap })
    expect(await inspectError({ swap_to: seal.component_id })).toContain('keyed')
    expect(await inspectError({ instance_id: inSlot.instance_id, swap_to: seal.component_id })).toContain('keyed')
    for (const swap_to of [seal.component_id, 'missing', binding.component_id, 'Emblem'])
      expect(await inspectError({ instance_id: markId, swap_to })).toContain('another available')
    const previous = await inspectSeal()
    const staleSwap = await inspectSwap(inner.component_id)
    expect(staleSwap).toMatchObject({
      instance_id: markId,
      component_id: seal.component_id,
      overrides_json: '{}',
      parent: seal.parent,
      replacement: { component_id: inner.component_id, revision: inner.revision },
    })
    await write(editStamp(await observeStamp(), 'Different'))
    expect(await write([swap(staleSwap)], true)).toContain('refused')
    const observed = await inspectSwap(inner.component_id)
    expect(observed.overrides_json).toBe('{"parts":{"stamp":{"use":{"props":{"label":"Different"}}}}}')
    expect(await write([{ ...swap(observed), detach: true }], true)).toContain('alone')
    expect(await write([swap(observed), change], true)).toContain('refused')
    expect(await write([swap({ ...observed, replacement: { ...observed.replacement, revision: 0 } })], true)).toContain(
      'refused',
    )
    const result = await write([swap(observed)])
    expect(result).toMatchObject({ changed: true, repeated: false, request_id: observed.request_id })
    expect(await write([swap(observed)])).toEqual({ ...result, repeated: true })
    expect(await write(editSeal(previous, 'Wrong component'), true)).toContain('refused')
    expect(await inspectSeal()).toMatchObject({
      instance_id: markId,
      component_id: inner.component_id,
      value: 'Inner',
      assignment: null,
      parent: seal.parent,
    })
    expect(await list()).toHaveLength(5)
    expect(await write([swap(await inspectSwap(seal.component_id))])).toMatchObject({ changed: true })
    expect(await inspectSeal()).toMatchObject({
      instance_id: markId,
      component_id: seal.component_id,
      value: 'Replacement',
      assignment: null,
    })
    expect(await observeStamp()).toMatchObject({ assignment: null, value: 'Inner' })
    expect((await inspect()).binding.value).toBe('Agent')
    expect(await inspectSlot(neighbor.instance_id)).toMatchObject({ assignment: 'Neighbor' })

    // The owner, a nested child and a placed child share an outer tag.
    // They commit as one write even though their positions differ.
    const left = await observeChild()
    const right = await inspectSlot(inSlot.instance_id)
    const slotBinding = (await message()).binding
    const leftChange = childChange(left, 'Left')[0]!
    const rightChange = editSlot(right, 'Right')[0]!
    const fill = fillMessage(slotBinding, 'Together')
    expect(await write([leftChange, leftChange], true)).toContain('once')
    expect(await write([leftChange, fillMessage({ ...slotBinding, frame_id: 'other' }, 'Wrong')], true)).toContain(
      'does not belong',
    )
    const otherWriter = slotBinding.request_id.startsWith('actor:') ? 'server' : 'actor'
    expect(
      await write(
        [leftChange, fillMessage({ ...slotBinding, request_id: otherWriter + ':' + Date.now() + ':other' }, 'Wrong')],
        true,
      ),
    ).toContain('refused')
    expect(
      await write([leftChange, rightChange, fillMessage({ ...slotBinding, value: 'Stale' }, 'Wrong')], true),
    ).toContain('refused')
    expect(await observeChild()).toMatchObject({ value: 'Configured' })
    expect(await inspectSlot(inSlot.instance_id)).toMatchObject({ value: 'Inner' })
    const combined = [leftChange, rightChange, fill]
    const together = await write(combined)
    expect(together).toMatchObject({ changed: true, repeated: false })
    expect(await write(combined)).toEqual({ ...together, repeated: true })
    expect(await write([fill, rightChange, leftChange], true)).toContain('refused')
    expect((await message()).binding.value).toBe('Together')
    const leftNow = await observeChild()
    const rightNow = await inspectSlot(inSlot.instance_id)
    expect(leftNow.value).toBe('Left')
    expect(rightNow.value).toBe('Right')
    const resetMessage = await message()
    await write([
      fillMessage(resetMessage.binding, z.string().parse(resetMessage.fallback)),
      ...childChange(leftNow, null),
      ...editSlot(rightNow, null),
    ])
    expect((await message()).binding.value).toBe('Hello')
    expect(await observeChild()).toMatchObject({ assignment: null })
    expect(await inspectSlot(inSlot.instance_id)).toMatchObject({ assignment: null })
    for (const [property, value, inherited] of edits) {
      const observe = async () => (await read({ instance_id, property })).binding
      const initial = await observe()
      expect(initial).toMatchObject({ assignment: null, value: inherited })
      const save = [{ instance_id, property_edit: { binding: initial, next: value } }]
      const saved = await write(save)
      expect(saved).toMatchObject({ changed: true, repeated: false, request_id: initial.request_id })
      expect(await write(save)).toEqual({ ...saved, repeated: true })
      const pinned = await observe()
      expect(pinned).toMatchObject({ assignment: value, value })
      const reset = [{ instance_id, property_edit: { binding: pinned, next: null } }]
      const restored = await write(reset)
      expect(restored).toMatchObject({ changed: true, repeated: false, request_id: pinned.request_id })
      expect(await write(reset)).toEqual({ ...restored, repeated: true })
      expect(await observe()).toMatchObject({ assignment: null, value: inherited })
    }
    // A separate frame keeps the final compact assertions above independent.
    const { read: inspectCut, list: listCut, get: askCut, write: sendCut } = tools(detachFrameId)
    const [outer, innerCopy] = await listCut()
    if (!outer || !innerCopy) throw new Error('Expected two instances')
    const instance = outer.instance_id
    const ask = { instance_id: instance, detach_instance: true }
    const detach = (instance_detach: object) => ({ instance_id: instance, instance_detach })
    const old = (await inspectCut(ask)).binding
    expect(old).toMatchObject({ instance_id: instance, frame_id: detachFrameId, component_id: outer.component_id })
    expect(await askCut({ ...ask, instance_id: innerCopy.instance_id }, true)).toContain('outer')
    expect(await askCut({ ...ask, reset_instance: true }, true)).toContain('either')
    const changeLabel = {
      instance_id: instance,
      props: { label: 'Keep this' },
      overrides: { hint: { text: 'Custom', attrs: { title: 'mine' } } },
    }
    expect(await sendCut([detach(old), changeLabel], true)).toContain('alone')
    expect(await sendCut([{ ...detach(old), detach: true }], true)).toContain('alone')
    expect(await sendCut([changeLabel], true)).toContain('guarded component command')
    // A descriptive attribute may survive a field edit, but must not
    // disappear through a whole-part reset or a raw override command.
    expect((await inspectCut({ instance_id: instance, property: 'label' })).binding.value).toBe('Keep this')
    expect(await askCut({ instance_id: instance, part: 'hint' }, true)).toContain('independent')
    const legacyHint = { instance_id: instance, part: 'hint', field: 'text' }
    const current = (await inspectCut(legacyHint)).binding
    expect(current.value).toBe('Custom')
    const update = [{ instance_id: instance, part_edit: { binding: current, next: literal('Updated hint') } }]
    expect(await sendCut(update)).toMatchObject({ changed: true })
    expect((await inspectCut(legacyHint)).binding.value).toBe('Updated hint')
    expect(await sendCut([detach(old)], true)).toContain('refused')
    const beforeSlot = (await inspectCut(ask)).binding
    const overrides = (await inspectCut({ instance_id: instance, edit_overrides: true })).binding
    await sendCut(
      [{ instance_id: instance, override_edit: { binding: overrides, parts: changeLabel.overrides } }],
      true,
    )
    await sendCut([
      {
        instance_id: instance,
        override_edit: { binding: overrides, parts: { message: { slot: '<em>Still here</em>' } } },
      },
    ])
    await expect.poll(() => sendCut([detach(beforeSlot)], true), { timeout: 5000 }).toContain('refused')
    const latest = (await inspectCut(ask)).binding
    expect(await sendCut([detach({ ...latest, revision: 0 })], true)).toContain('refused')
    const cut = await sendCut([detach(latest)])
    expect(cut).toMatchObject({ changed: true, repeated: false, request_id: latest.request_id })
    expect(await sendCut([detach(latest)])).toEqual({ ...cut, repeated: true })
    const remaining = await listCut()
    expect(remaining).toHaveLength(5)
    expect(remaining[0]).toMatchObject({ instance_id: innerCopy.instance_id, component_id: innerCopy.component_id })
    expect(remaining[0]!.parent_instance_id).toBeUndefined()
    const childAfter = (await inspectCut({ instance_id: innerCopy.instance_id, property: 'label' })).binding
    expect(childAfter.value).toBe('Configured')
    await sendCut([
      { instance_id: innerCopy.instance_id, property_edit: { binding: childAfter, next: 'Still linked' } },
    ])

    const { read: inspectOwner, list: listOwner, get: askOwner, write: resetOwner } = tools(resetFrameId)
    const [owner, childOfOwner] = await listOwner()
    if (!owner || !childOfOwner) throw new Error('Expected an owner and child')
    const options = { instance_id: owner.instance_id, reset_slot_owner: true }
    expect(await askOwner({ ...options, instance_id: childOfOwner.instance_id }, true)).toContain('outer')
    expect(await askOwner({ ...options, detach_instance: true }, true)).toContain('either')
    const observation = await inspectOwner(options)
    expect(observation.slots).toEqual(['note', 'message'])
    expect(observation.clears).toContain('placed children')
    const clearOwner = (slot_owner_reset: object) => ({ instance_id: owner.instance_id, slot_owner_reset })
    const original = observation.binding
    const clearAll = clearOwner(original)
    expect(await resetOwner([clearAll, clearAll], true)).toContain('alone')
    expect(await resetOwner([{ ...clearAll, reset: true }], true)).toContain('alone')
    expect(await resetOwner([clearOwner({ ...original, revision: 0 })], true)).toContain('refused')
    const staleOwner = (await inspectOwner(options)).binding
    const clearedOwner = await resetOwner([clearAll])
    expect(clearedOwner).toMatchObject({ changed: true, repeated: false, request_id: original.request_id })
    expect(await resetOwner([clearAll])).toEqual({ ...clearedOwner, repeated: true })
    expect(await resetOwner([clearOwner(staleOwner)], true)).toContain('refused')
    const afterReset = await listOwner()
    expect(afterReset.map((item: { instance_id: string }) => item.instance_id)).toEqual(
      expect.arrayContaining([owner.instance_id, childOfOwner.instance_id]),
    )
    const defaults = await inspectOwner({ instance_id: owner.instance_id, property: 'label' })
    expect(defaults.binding).toMatchObject({ assignment: null, value: 'Hi' })
  } finally {
    await client.close()
  }
}
