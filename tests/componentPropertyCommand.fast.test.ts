import { definitionVersions } from '../shared/components.ts'
import { nestedInstanceId, escapeAttr, slotFill } from '../shared/componentEngine.ts'
import { expect, it } from 'vitest'
import { preparePropertyEdit, propertyRequest } from '../shared/componentPropertyCommand.ts'
import { blankComponent } from '../shared/framePipeline.ts'
import { restingHtml } from '../shared/frameRest.ts'
import { htmlComponentRuntime } from '../shared/htmlComponentRuntime.ts'
import { sameStored, withoutSlotKeys } from '../shared/slotKeys.ts'

const button = {
  ...blankComponent(() => 'cbutton001', { name: 'Button', by: 'Ada', now: 1 }),
  rev: 4,
  template: '<button data-doop-part="root" data-doop-prop="label">Buy</button>',
  props: [
    { name: 'label', type: 'text' as const },
    { name: 'tone', type: 'enum' as const, options: ['red', 'blue'], default: 'red' },
  ],
}
const use = '<doop-use component="cbutton001" id="abc123"></doop-use>'
const prefix = '<!-- 🐙 --><h1  class="title">Buy &amp; sell</h1>'
const snapshot = {
  canvasId: 'canvas',
  frameId: 'frame',
  version: 20,
  source: restingHtml(prefix + use, [button]),
  components: [button],
}
const command = {
  type: 'set-component-property',
  requestId: 'request-1',
  canvasId: 'canvas',
  frameId: 'frame',
  baseVersion: 20,
  componentId: button.id,
  revision: 4,
  instanceId: 'abc123',
  property: 'label',
  expected: { kind: 'inherit' },
  expectedValue: 'Buy',
  next: { kind: 'literal', value: 'Buy' },
}

it('refuses new base64 in a direct property edit', () => {
  const next = { kind: 'literal', value: 'data:image/png;base64,iVBORw0KGgo=' }
  expect(preparePropertyEdit(snapshot, { ...command, next })).toMatchObject({ kind: 'invalid' })
})

it('edits an older standalone root alongside a main and keeps unrelated overrides through a main change', () => {
  const def = {
    ...button,
    template:
      '<button data-doop-part="root" style="background: blue; padding: 12px"><span data-doop-part="title" data-doop-prop="label">Buy</span><small data-doop-part="note">Hint</small></button>',
  }
  const main = '<section data-doop-component="cbutton001">Shared</section>'
  const overrides = escapeAttr(
    JSON.stringify({
      note: { style: { color: 'purple' }, text: 'Only here' },
      root: { attrs: { 'data-doop-name': 'Checkout' }, style: { 'background-color': 'red' } },
    }),
  )
  const ref = `<doop-use component="cbutton001" data-doop-part="root" id="abc123" label="Save" overrides="${overrides}"></doop-use>`
  const page = { ...snapshot, source: restingHtml(main + ref, [def]), components: [def] }
  const { property: _property, ...base } = command
  const width = {
    ...base,
    type: 'set-component-part-field',
    part: 'root',
    field: { style: 'width' },
    expectedValue: null,
    next: { kind: 'literal', value: '160px' },
  }
  const result = preparePropertyEdit(page, width)
  if (result.kind !== 'ready') throw new Error(result.kind)
  expect(result.source.startsWith(main)).toBe(true)
  expect(preparePropertyEdit({ ...page, source: result.source, version: 21 }, width).kind).toBe('conflict')
  const revised = { ...def, rev: 5, template: def.template.replace('12px', '24px') }
  const html = htmlComponentRuntime.resolve(result.source, { components: [revised], themes: [], tokens: [] }, 'test')
  for (const expected of [
    '>Save</span>',
    'data-doop-name="Checkout"',
    'padding: 24px',
    'background-color: red',
    'color: purple',
    'Only here',
    'width: 160px',
  ])
    expect(html).toContain(expected)
  expect(restingHtml(html, [revised])).toBe(result.source)
  const reset = preparePropertyEdit(
    { ...page, source: result.source, components: [revised], version: 21 },
    { ...width, ...result.inverse, revision: 5 },
  )
  expect(reset).toMatchObject({ kind: 'ready', source: page.source })
  for (const invalid of [
    ref.replace('part="root"', 'part="note"'),
    main.replace('Shared', ref),
    main.replace('Shared', '<template>' + ref + '</template>'),
  ]) {
    expect(preparePropertyEdit({ ...page, source: restingHtml(invalid, [def]) }, width).kind).toBe('unsupported')
  }
})

it('keeps a pin, an empty literal, inheritance and a no-op distinct', () => {
  const pinned = preparePropertyEdit(snapshot, command)
  if (pinned.kind !== 'ready') throw new Error(pinned.kind)
  expect(pinned).toEqual({
    kind: 'ready',
    requestId: command.requestId,
    canvasId: 'canvas',
    frameId: 'frame',
    baseVersion: 20,
    references: new Map([
      [command.instanceId, { before: use, after: use.replace('></doop-use>', ' label="Buy"></doop-use>') }],
    ]),
    source: prefix + use.replace('></doop-use>', ' label="Buy"></doop-use>'),
    required: [button],
    inverse: {
      componentId: button.id,
      revision: 4,
      instanceId: 'abc123',
      property: 'label',
      expected: command.next,
      expectedValue: 'Buy',
      next: command.expected,
    },
  })
  const now = { ...snapshot, source: pinned.source }
  // The same displayed label has a different assignment.
  expect(preparePropertyEdit(now, command).kind).toBe('conflict')
  expect(preparePropertyEdit(now, { ...command, expected: command.next }).kind).toBe('unchanged')
  const empty = { kind: 'literal', value: '' }
  const blank = preparePropertyEdit(now, { ...command, expected: command.next, next: empty })
  if (blank.kind !== 'ready') throw new Error(blank.kind)
  expect(blank.source).toContain(' label=""')
  const reset = preparePropertyEdit(
    { ...snapshot, source: blank.source },
    {
      ...command,
      expected: empty,
      expectedValue: '',
      next: { kind: 'inherit' },
    },
  )
  expect(reset).toMatchObject({ kind: 'ready', source: snapshot.source })
})

it('checks the observed frame, definition, assignment and effective value separately', () => {
  for (const change of [
    { canvasId: 'other' },
    { frameId: 'other' },
    { baseVersion: 21 },
    { componentId: 'other' },
    { revision: 3 },
    { instanceId: 'def456' },
    { expectedValue: 'Old' },
    { expected: command.next },
  ])
    expect(preparePropertyEdit(snapshot, { ...command, ...change }).kind).toBe('conflict')
  const changed = { ...button, template: button.template.replace('Buy', 'New') }
  expect(preparePropertyEdit({ ...snapshot, components: [changed] }, command).kind).toBe('conflict')
  const variant = { ...command, property: 'tone', expectedValue: 'red', next: { kind: 'literal', value: 'blue' } }
  expect(preparePropertyEdit(snapshot, variant).kind).toBe('ready')
  expect(preparePropertyEdit(snapshot, { ...variant, expectedValue: 'blue' }).kind).toBe('conflict')
  expect(preparePropertyEdit(snapshot, { ...variant, next: command.next }).kind).toBe('unsupported')
  const invalidTone = restingHtml(use.replace('id=', 'tone="yellow" id='), [button])
  expect(
    preparePropertyEdit(
      { ...snapshot, source: invalidTone },
      {
        ...variant,
        expected: { kind: 'literal', value: 'yellow' },
        expectedValue: 'yellow',
      },
    ).kind,
  ).toBe('unsupported')
})

it('never accepts source, bindings, component snapshots or a reset inferred from malformed input', () => {
  for (const change of [
    { type: 'other' },
    { requestId: '' },
    { baseVersion: 1.5 },
    { revision: -1 },
    { instanceId: 'bad' },
    { expectedValue: undefined },
    { expected: { kind: 'inherit', value: 'Buy' } },
    { next: { kind: 'literal' } },
    { next: { kind: 'literal', value: '\0' } },
    { next: { kind: 'literal', value: '\uD800' } },
    { next: { kind: 'unknown' } },
    { next: null },
    { property: 'component' },
    { source: use },
    { required: [] },
    { binding: { property: 'other' } },
    { components: [] },
  ])
    expect(preparePropertyEdit(snapshot, { ...command, ...change }).kind).toBe('invalid')
  expect(preparePropertyEdit(snapshot, null).kind).toBe('invalid')
  const unbound = { ...button, template: '<button data-doop-part="root">Buy</button>' }
  expect(preparePropertyEdit({ ...snapshot, components: [unbound] }, command).kind).toBe('unsupported')
})

it('collects conditional dependencies only for the owner being published', () => {
  const icon = { ...button, id: 'icon', template: '<i data-doop-part="root"></i>' }
  const card = {
    ...button,
    id: 'card',
    template:
      '<div data-doop-part="root"><b data-doop-part="label" data-doop-prop="label">Buy</b><doop-use component="icon" data-doop-if="show" data-doop-part="a"></doop-use></div>',
  }
  const components = [button, card, icon, { ...button, id: 'unused', template: '' }]
  const sibling = '<doop-use component="card" id="def456"></doop-use>'
  const source = restingHtml(use + sibling + sibling.replace('def456', 'xyz789'), components)
  const result = preparePropertyEdit({ ...snapshot, components, source }, command)
  if (result.kind !== 'ready') throw new Error(result.kind)
  expect(result.required).toEqual([button])
  const edit = { ...command, componentId: card.id, instanceId: 'def456' }
  expect(preparePropertyEdit({ ...snapshot, components, source }, edit)).toMatchObject({
    kind: 'ready',
    required: [icon, card],
  })
  expect(result.source.slice(result.source.indexOf(sibling))).toBe(source.slice(use.length))
  for (const defs of [
    [button, card],
    [button, card, { ...icon, template: '' }],
    [button, card, { ...icon, template: card.template }],
  ]) {
    const page = { ...snapshot, source, components: defs }
    expect(preparePropertyEdit(page, command).kind).toBe('ready')
    expect(preparePropertyEdit(page, edit).kind).toBe('unsupported')
  }
  expect(preparePropertyEdit({ ...snapshot, source, components: [button, card, icon, icon] }, command).kind).toBe(
    'unsupported',
  )
})

it('still guards unrelated definitions when converting an expanded row during a save', () => {
  const other = { ...button, id: 'other', name: 'Other' }
  const components = [button, other]
  const source = restingHtml(use + use.replace(button.id, other.id).replace('abc123', 'def456'), components)
  const expanded: string = htmlComponentRuntime.resolve(
    source,
    { components, tokens: [], themes: [] },
    snapshot.frameId,
  )
  const request = propertyRequest('server', 'canvas', 'ada', {
    ...command,
    requestId: 'server:' + Date.now() + ':expanded',
  })
  if (request.kind !== 'request') throw new Error(request.kind)
  const result = request.prepare({ ...snapshot, components, source: expanded as typeof source })
  expect(result).toMatchObject({ kind: 'ready', required: expect.arrayContaining(components) })
})

it('preserves opaque sibling overrides and redundant head tags byte for byte', () => {
  for (const change of [
    { hidden: true },
    { html: '<strong>Keep</strong>' },
    { attrs: { 'data-doop-id': 'xyz789', 'data-doop-action': 'open' } },
    { style: { color: 'red' } },
  ]) {
    const raw = escapeAttr(JSON.stringify({ root: change }))
    const sibling = use.replace('abc123', 'def456').replace('></doop-use>', ` overrides="${raw}"></doop-use>`)
    const before = '<html><head></head><head><body>' + sibling
    const source = restingHtml(before + use + '</body></html>', [button])
    const patch = preparePropertyEdit({ ...snapshot, source }, command)
    if (patch.kind !== 'ready') throw new Error(patch.kind)
    expect(patch.source).toBe(before + use.replace('></doop-use>', ' label="Buy"></doop-use>') + '</body></html>')
    expect(preparePropertyEdit({ ...snapshot, source: patch.source }, { ...command, ...patch.inverse })).toMatchObject({
      kind: 'ready',
      source,
    })
  }
})

it('refuses hidden dependencies and target IDs the resolver would also expand', () => {
  const other = use.replace('abc123', 'def456')
  for (const extra of [
    other.replace('id=', 'overrides="{}" id='),
    other.replace('id=', `overrides="${escapeAttr(JSON.stringify({ root: { html: use } }))}" id=`),
    use.replace('id=', 'data-doop-id='),
  ]) {
    const source = restingHtml(use + extra, [button])
    expect(preparePropertyEdit({ ...snapshot, source }, command).kind).toBe('unsupported')
  }
  const source = restingHtml(use + '<select>' + use + '</select>', [button])
  expect(
    htmlComponentRuntime
      .resolve(source, { components: [button], tokens: [], themes: [] }, 'select')
      .match(/data-doop-id="abc123"/g),
  ).toHaveLength(2)
  expect(preparePropertyEdit({ ...snapshot, source }, command).kind).toBe('unsupported')
})

it('rebases onto a newer heading but requires the same unique instance, binding and assignment', () => {
  const heading = '<h1>Changed</h1>'
  const newer = { ...snapshot, version: 25, source: restingHtml(heading + use, [button]) }
  expect(preparePropertyEdit(newer, command)).toMatchObject({
    kind: 'ready',
    baseVersion: 25,
    source: heading + use.replace('></doop-use>', ' label="Buy"></doop-use>'),
  })
  for (const html of [
    heading,
    use + use,
    use.replace('id=', 'label="Buy" id='),
    use.replace('id=', 'label="Sold" id='),
    use.replace(button.id, 'other'),
  ]) {
    expect(preparePropertyEdit({ ...newer, source: restingHtml(html, [button]) }, command).kind).toBe('conflict')
  }
  expect(preparePropertyEdit({ ...newer, components: [{ ...button, rev: 5 }] }, command).kind).toBe('conflict')
})

it('binds retries to the original writer, authenticated principal and normalized intent, even after eviction', () => {
  const now = Date.now()
  const input = { ...command, requestId: 'server:' + now + ':abc' }
  const open = (request: unknown, principal = 'ada') => {
    const result = propertyRequest('server', 'canvas', principal, request)
    if (result.kind !== 'request') throw new Error(result.kind)
    return result
  }
  const request = open(input)
  const patch = request.prepare(snapshot)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  const receipt = request.receipt(patch, 21)
  expect(open(Object.fromEntries(Object.entries(input).reverse())).check(receipt)).toEqual({
    kind: 'repeated',
    version: 21,
    changed: true,
  })
  expect(open({ ...input, baseVersion: 19 }).check(receipt)?.kind).toBe('conflict')
  expect(open(input, 'eve').check(receipt)?.kind).toBe('conflict')
  expect(propertyRequest('actor', 'canvas', 'ada', input).kind).toBe('conflict')
  expect(propertyRequest('server', 'canvas', 'ada', command).kind).toBe('invalid')
  for (const stamp of [now - 86400000, now + 600000]) {
    expect(open({ ...input, requestId: 'server:' + stamp + ':abc' }).check()?.kind).toBe('conflict')
  }
})

it('refuses unusable inverses and only reverses a live record for the same scope', () => {
  const stamp = 'server:' + Date.now() + ':'
  const input = { ...command, requestId: stamp + 'original', next: { kind: 'literal', value: '' } }
  const open = (data: unknown) => {
    const result = propertyRequest('server', 'canvas', 'ada', data)
    if (result.kind !== 'request') throw new Error(result.kind)
    return result
  }
  const request = open(input)
  const patch = request.prepare(snapshot)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  const receipt = request.receipt(patch, 21)
  const current = { ...snapshot, source: patch.source, version: 21 }
  const undo = {
    type: 'reverse-component-property',
    canvasId: 'canvas',
    frameId: 'frame',
    requestId: stamp + 'undo',
    targetRequestId: input.requestId,
  }
  const reverse = open(undo)
  expect(reverse.prepare(current, receipt)).toMatchObject({ kind: 'ready', source: snapshot.source })
  for (const change of [{ inverse: null }, { inverse: '{bad' }, { inverse: '{}' }, { expiresAt: Date.now() - 1 }]) {
    expect(reverse.prepare(current, { ...receipt, ...change }).kind).toBe('conflict')
  }
  expect(open({ ...undo, frameId: 'other' }).prepare({ ...current, frameId: 'other' }, receipt).kind).toBe('conflict')
  expect(reverse.prepare({ ...current, components: [{ ...button, rev: 5 }] }, receipt).kind).toBe('conflict')
  const same = open({ ...input, next: input.expected }).prepare(snapshot)
  expect(same).toMatchObject({ kind: 'unchanged', inverse: null })
  const flags = [{ ...button, props: [{ name: 'active', type: 'boolean' as const }] }]
  const malformed = restingHtml(use.replace('id=', 'active="yes" id='), flags)
  expect(
    preparePropertyEdit(
      { ...snapshot, source: malformed, components: flags },
      {
        ...command,
        property: 'active',
        expected: { kind: 'literal', value: 'yes' },
        expectedValue: 'yes',
        next: { kind: 'inherit' },
      },
    ).kind,
  ).toBe('unsupported')
})

const child = '<doop-use component="cbutton001" data-doop-part="action"></doop-use>'
const card = {
  ...button,
  id: 'card',
  name: 'Card',
  rev: 2,
  template: `<section data-doop-part="root"><b data-doop-part="title" data-doop-prop="label">Title</b>${child}${child.replace('action', 'second')}</section>`,
}
const outer = '<doop-use component="card" id="def456" label="Card"></doop-use>'
const sibling = outer.replace('def456', 'ghi789')
const cards = {
  ...snapshot,
  components: [card, button],
  source: restingHtml(prefix + outer + sibling, [card, button]),
}
const parent = { instanceId: 'def456', componentId: card.id, revision: card.rev, part: 'action' }
const nested = { ...command, parent, instanceId: nestedInstanceId(parent.instanceId, parent.part) }

it('pins a single keyed child and undoes it after separate parent and sibling edits', () => {
  const stamp = 'server:' + Date.now() + ':'
  const request = propertyRequest('server', 'canvas', 'ada', { ...nested, requestId: stamp + 'pin' })
  if (request.kind !== 'request') throw new Error(request.kind)
  const pin = request.prepare(cards)
  if (pin.kind !== 'ready' || !('references' in pin)) throw new Error(pin.kind)
  expect(pin.inverse).toMatchObject({ parent, instanceId: nested.instanceId })
  expect(pin.references.get(parent.instanceId)?.before).toBe(outer)
  expect(pin.source).toBe(prefix + pin.references.get(parent.instanceId)!.after + sibling)
  expect(pin.source).toContain(' overrides=')
  const pinned = { ...cards, version: 21, source: pin.source }
  expect(preparePropertyEdit(pinned, nested).kind).toBe('conflict')
  expect(preparePropertyEdit(pinned, { ...nested, expected: nested.next }).kind).toBe('unchanged')

  const other = {
    ...nested,
    parent: { ...parent, part: 'second' },
    instanceId: nestedInstanceId(parent.instanceId, 'second'),
    next: { kind: 'literal', value: '<Buy "today" & save>' },
  }
  const second = preparePropertyEdit(pinned, other)
  if (second.kind !== 'ready') throw new Error(second.kind)
  const rename = {
    ...command,
    componentId: card.id,
    revision: card.rev,
    instanceId: parent.instanceId,
    expected: { kind: 'literal', value: 'Card' },
    expectedValue: 'Card',
    next: { kind: 'literal', value: 'Changed' },
  }
  const renamed = preparePropertyEdit({ ...pinned, source: second.source }, rename)
  if (renamed.kind !== 'ready') throw new Error(renamed.kind)
  const view = htmlComponentRuntime.resolve(
    renamed.source,
    { components: cards.components, tokens: [], themes: [] },
    'cards',
  )
  expect(view).toContain('>Changed</b>')
  expect(view).toContain('&lt;Buy "today" &amp; save&gt;')
  expect(restingHtml(view, cards.components)).toBe(renamed.source)
  const undo = propertyRequest('server', 'canvas', 'ada', {
    type: 'reverse-component-property',
    canvasId: 'canvas',
    frameId: 'frame',
    requestId: stamp + 'undo',
    targetRequestId: stamp + 'pin',
  })
  if (undo.kind !== 'request') throw new Error(undo.kind)
  const restored = undo.prepare({ ...cards, source: renamed.source, version: 23 }, request.receipt(pin, 21))
  if (restored.kind !== 'ready') throw new Error(restored.kind)
  const alone = preparePropertyEdit(cards, other)
  if (alone.kind !== 'ready') throw new Error(alone.kind)
  expect(restored.source).toBe(alone.source.replace('label="Card"', 'label="Changed"'))
})

it('retains other child properties and removes only the final empty assignment on reset', () => {
  const blank = preparePropertyEdit(cards, { ...nested, next: { kind: 'literal', value: '' } })
  if (blank.kind !== 'ready') throw new Error(blank.kind)
  const blankCards = { ...cards, source: blank.source }
  const variant = preparePropertyEdit(blankCards, {
    ...nested,
    property: 'tone',
    expectedValue: 'red',
    next: { kind: 'literal', value: 'blue' },
  })
  if (variant.kind !== 'ready') throw new Error(variant.kind)
  expect(preparePropertyEdit({ ...cards, source: variant.source }, { ...command, ...variant.inverse })).toMatchObject({
    kind: 'ready',
    source: blank.source,
  })
  expect(preparePropertyEdit(blankCards, { ...command, ...blank.inverse })).toMatchObject({
    kind: 'ready',
    source: cards.source,
  })
})

it('refuses stale, ambiguous, hidden, swapped and unsupported child positions', () => {
  for (const change of [{ revision: 3 }, { instanceId: 'abc123' }, { componentId: button.id }, { part: 'second' }])
    expect(preparePropertyEdit(cards, { ...nested, parent: { ...parent, ...change } }).kind).toBe('conflict')
  for (const change of [{ instanceId: 'abc123' }, { revision: 2 }, { expectedValue: 'Old' }])
    expect(preparePropertyEdit(cards, { ...nested, ...change }).kind).toBe('conflict')
  expect(preparePropertyEdit(cards, { ...nested, parent: { ...parent, slot: 'other' } }).kind).toBe('invalid')
  for (const use of [
    child + child,
    child + '<b data-doop-part="action"></b>',
    child.replace(button.id, 'other'),
    child.replace('component=', 'label="Pinned" component='), // the caller still expects Buy
    child.replace('component=', 'class="banner" component='),
    child.replace('component=', 'unknown="x" component='),
    child.replace('component=', 'tone="invalid" component='),
    child.replace('component=', 'data-doop-id="xyz123" component='),
    `<i data-doop-if="visible">${child}</i>`,
    `<p data-doop-prop="label">${child}</p>`,
  ]) {
    const components = [{ ...card, template: card.template.replace(child, use) }, button]
    expect(preparePropertyEdit({ ...cards, components }, nested).kind).toBe('conflict')
  }
  for (const raw of [
    '{',
    '{}',
    '{"action":{"swap":"other"}}',
    '{"action":{"use":{"props":{"label":"Buy","label":"Buy"}}}}',
    '{"missing":{"use":{"props":{"label":"Buy"}}}}',
  ]) {
    const source = restingHtml(outer.replace('id=', `overrides="${escapeAttr(raw)}" id=`), cards.components)
    expect(preparePropertyEdit({ ...cards, source }, nested).kind).toBe('unsupported')
  }
})

const link = {
  ...button,
  id: 'clink00001',
  rev: 6,
  name: 'Link',
  template: '<a data-doop-part="root" data-doop-prop="label">Follow</a>',
}
const replacements = [...cards.components, link]
function swappedSource(swap: string) {
  const overrides = escapeAttr(JSON.stringify({ action: { swap, use: {} } }))
  const instance = outer.replace('></doop-use>', ` overrides="${overrides}"></doop-use>`)
  return restingHtml(prefix + instance + sibling, replacements)
}
const swapped = { ...cards, components: replacements, source: swappedSource(link.id) }
const follow = { ...nested, componentId: link.id, revision: link.rev, expectedValue: 'Follow' }

it('edits the replacement definition and keeps its swap through last-pin reset and compaction', () => {
  expect(preparePropertyEdit(swapped, nested).kind).toBe('conflict')
  expect(preparePropertyEdit({ ...swapped, source: cards.source }, follow).kind).toBe('conflict')
  expect(preparePropertyEdit(swapped, { ...follow, revision: 5 }).kind).toBe('conflict')
  for (const value of ['', 'Follow', 'Visit & explore']) {
    const patch = preparePropertyEdit(swapped, { ...follow, next: { kind: 'literal', value } })
    if (patch.kind !== 'ready') throw new Error(patch.kind)
    expect(patch.required).toEqual(expect.arrayContaining(replacements))
    expect(patch.source).toBe(prefix + patch.references.get(parent.instanceId)!.after + sibling)
    const resources = { components: replacements, themes: [], tokens: [] }
    const view = htmlComponentRuntime.resolve(patch.source, resources, 'cards')
    expect(view).toContain(`>${escapeAttr(value)}</a>`)
    expect(restingHtml(view, replacements)).toBe(patch.source)
    const undo = { ...command, ...patch.inverse }
    const reset = preparePropertyEdit({ ...swapped, source: patch.source }, undo)
    if (reset.kind !== 'ready') throw new Error(reset.kind)
    expect(reset.source).toBe(swapped.source)
    const restored = htmlComponentRuntime.resolve(reset.source, resources, 'cards')
    expect(restored).toContain('>Follow</a>')
    expect(restingHtml(restored, replacements)).toBe(reset.source)
    expect(preparePropertyEdit(cards, undo).kind).toBe('conflict')
  }
})

it('checks swaps on the edited reference and preserves unrelated swaps', () => {
  const other = {
    ...command,
    instanceId: 'ghi789',
    componentId: card.id,
    revision: card.rev,
    expected: { kind: 'literal', value: 'Card' },
    expectedValue: 'Card',
  }
  const owner = { ...other, instanceId: parent.instanceId }
  for (const swap of [link.name, 'missing', button.id, card.id]) {
    const page = { ...swapped, source: swappedSource(swap) }
    expect(preparePropertyEdit(page, other).kind).toBe('ready')
    expect(preparePropertyEdit(page, owner).kind).toBe('unsupported')
  }
  const recursive = { ...link, template: '<div><doop-use component="card"></doop-use></div>' }
  for (const replacement of [recursive, { ...link, template: '' }, { ...link, status: 'deleted' as const }]) {
    const components = [...cards.components, replacement]
    expect(preparePropertyEdit({ ...swapped, components }, other).kind).toBe('ready')
    expect(preparePropertyEdit({ ...swapped, components }, owner).kind).toBe('unsupported')
  }
  const icon = { ...button, id: 'cicon00001', name: 'Icon' }
  const rich = { ...link, template: `<div><doop-use component="${icon.id}"></doop-use></div>` }
  const components = [...cards.components, rich, icon]
  expect(preparePropertyEdit({ ...swapped, components }, other)).toMatchObject({
    kind: 'ready',
    required: [button, card],
  })
  expect(preparePropertyEdit({ ...swapped, components }, owner)).toMatchObject({
    kind: 'ready',
    required: expect.arrayContaining(components),
  })
})

const shelf = {
  ...card,
  id: 'shelf',
  name: 'Shelf',
  rev: 7,
  template: '<aside data-doop-part="root"><doop-use component="card" data-doop-part="item"></doop-use></aside>',
}
const container = { instanceId: 'jkl012', componentId: shelf.id, revision: shelf.rev, part: 'item' }
const item = { ...parent, instanceId: nestedInstanceId(container.instanceId, container.part) }
const deep = {
  ...command,
  parent: { ...container, through: [item] },
  instanceId: nestedInstanceId(item.instanceId, item.part),
}
function shelves(parts?: string) {
  const overrides = parts ? ` overrides="${escapeAttr(parts)}"` : ''
  const components = [...replacements, shelf]
  const source = restingHtml(
    prefix + `<doop-use component="shelf" id="jkl012"${overrides}></doop-use>` + sibling,
    components,
  )
  return { ...snapshot, components, source }
}

it('inherits configured props through nested styles, equal pins, parent revisions, reset and undo', () => {
  const panel = { ...shelf, template: shelf.template.replace('component="card"', 'component="card" label="Panel"') }
  const configured = (label: string, tone: string, rev: number) => ({
    ...card,
    rev,
    template: card.template.replace(child, child.replace('component=', `label="${label}" tone="${tone}" component=`)),
  })
  const page = { ...shelves(), components: [panel, configured('Continue', 'red', 2), button] }
  function view(source: typeof page.source, components = page.components) {
    const html = htmlComponentRuntime.resolve(source, { components, tokens: [], themes: [] }, 'configured')
    expect(restingHtml(html, components)).toBe(source)
    expect(html).toContain('>Panel</b>')
    return html
  }
  const { property: _property, ...target } = deep
  const style = {
    ...target,
    type: 'set-component-part-field',
    part: 'root',
    field: { style: 'opacity' },
    expectedValue: null,
    next: { kind: 'literal', value: '0.5' },
  }
  const styled = preparePropertyEdit(page, style)
  if (styled.kind !== 'ready') throw new Error(styled.kind)
  expect(styled.source).not.toContain('Continue')
  const rendered = view(styled.source)
  expect(rendered).toContain('>Continue</button>')
  // Typing the child's own default over an inherited label is still a local edit.
  const inline = restingHtml(rendered.replace('>Continue</button>', '>Buy</button>'), page.components)
  expect(view(inline)).toMatch(/<button[^>]*style="opacity: 0.5"[^>]*>Buy<\/button>/)
  const label = { ...deep, expectedValue: 'Continue', next: { kind: 'literal', value: 'Continue' } }
  const pin = preparePropertyEdit({ ...page, source: styled.source }, label)
  if (pin.kind !== 'ready') throw new Error(pin.kind)
  expect(view(pin.source)).toContain('opacity: 0.5')
  expect(preparePropertyEdit({ ...page, source: pin.source }, label).kind).toBe('conflict')
  const revised = { ...page, source: pin.source, components: [panel, configured('Next', 'blue', 3), button] }
  const html = view(pin.source, revised.components)
  expect(html).toContain('>Continue</button>')
  expect(html).toContain('data-tone="blue"')
  expect(html).toContain('opacity: 0.5')
  expect(view(styled.source, revised.components)).not.toContain('Continue')
  const reset = { ...label, ...pin.inverse }
  expect(preparePropertyEdit(revised, reset).kind).toBe('conflict')
  const updated = { ...deep.parent, through: [{ ...item, revision: 3 }] }
  const cleared = preparePropertyEdit(revised, { ...reset, parent: updated })
  if (cleared.kind !== 'ready') throw new Error(cleared.kind)
  expect(cleared.source).toBe(styled.source)
  expect(cleared.inverse).toMatchObject({ expected: { kind: 'inherit' }, expectedValue: 'Next' })
  expect(preparePropertyEdit({ ...revised, source: cleared.source }, { ...label, ...cleared.inverse })).toMatchObject({
    kind: 'ready',
    source: pin.source,
  })
  expect(preparePropertyEdit({ ...page, source: styled.source }, { ...style, ...styled.inverse })).toMatchObject({
    kind: 'ready',
    source: page.source,
  })
})

const navItem = {
  ...button,
  slots: [{ name: 'icon', suggested: [] }],
  template:
    '<div data-doop-part="root"><i data-doop-slot="icon" data-doop-part="glyph">Default</i><b data-doop-part="label" data-doop-prop="label">Buy</b></div>',
}
const iconFill = '<template slot="icon"><i data-lucide="chevron-left"></i></template>'
function railPage(fill = iconFill, props = ' label="Back"') {
  const item = child.replace('></doop-use>', props + '>' + fill + '</doop-use>')
  const rail = {
    ...card,
    template: card.template
      .replace(child, item)
      .replace(child.replace('action', 'second'), item.replace('action', 'second').replace('chevron-left', 'home')),
  }
  const components = [rail, navItem]
  return { ...snapshot, components, source: restingHtml(outer, components) }
}

it('keeps template icons inherited across rail styles, nested pins, edits to the main and undo', () => {
  const page = railPage()
  const { property: _property, ...base } = command
  const style = {
    ...base,
    type: 'set-component-part-field',
    componentId: card.id,
    revision: card.rev,
    instanceId: parent.instanceId,
    part: 'root',
    field: { style: 'opacity' },
    expectedValue: null,
    next: { kind: 'literal', value: '0.7' },
  }
  const owner = preparePropertyEdit(page, style)
  if (owner.kind !== 'ready') throw new Error(owner.kind)
  const pin = { ...nested, expectedValue: 'Back', next: { kind: 'literal', value: 'Return' } }
  const label = preparePropertyEdit({ ...page, source: owner.source }, pin)
  if (label.kind !== 'ready') throw new Error(label.kind)
  const local = {
    ...style,
    componentId: button.id,
    revision: button.rev,
    instanceId: nested.instanceId,
    parent,
    next: { kind: 'literal', value: '0.5' },
  }
  const styled = preparePropertyEdit({ ...page, source: label.source }, local)
  if (styled.kind !== 'ready') throw new Error(styled.kind)
  const render = (source: typeof page.source, components = page.components) => {
    const view = htmlComponentRuntime.resolve(source, { components, tokens: [], themes: [] }, 'rail')
    expect(restingHtml(view, components)).toBe(source)
    expect(source).not.toContain('lucide')
    expect(view).toContain('data-lucide="home"')
    expect(view).not.toContain('>Default<')
    return view
  }
  expect(render(owner.source)).toContain('opacity: 0.7')
  expect(render(label.source)).toContain('>Return</b>')
  const html = render(styled.source)
  expect(html).toContain('opacity: 0.5')
  expect(html).toContain('data-lucide="chevron-left"')
  expect(html).toContain('>Back</b>')
  const revised = page.components.map((d) =>
    d.id === card.id ? { ...d, rev: d.rev + 1, template: d.template.replace('chevron-left', 'arrow-left') } : d,
  )
  const updated = render(styled.source, revised)
  expect(updated).toContain('data-lucide="arrow-left"')
  expect(updated).toContain('>Return</b>')
  expect(
    preparePropertyEdit({ ...page, components: revised, source: styled.source }, { ...local, ...styled.inverse }).kind,
  ).toBe('conflict')
  expect(preparePropertyEdit({ ...page, source: styled.source }, { ...local, ...styled.inverse })).toMatchObject({
    kind: 'ready',
    source: label.source,
  })
  expect(preparePropertyEdit({ ...page, source: label.source }, { ...pin, ...label.inverse })).toMatchObject({
    kind: 'ready',
    source: owner.source,
  })
  expect(preparePropertyEdit({ ...page, source: owner.source }, { ...style, ...owner.inverse })).toMatchObject({
    kind: 'ready',
    source: page.source,
  })
})

it('preserves the icon when just props or just the fill come from the parent', () => {
  for (const [page, expectedValue, icon] of [
    [railPage('', ' label="Back"'), 'Back', '>Default<'],
    [railPage(iconFill, ''), 'Buy', 'data-lucide="chevron-left"'],
  ] as const) {
    const patch = preparePropertyEdit(page, { ...nested, expectedValue, next: { kind: 'literal', value: 'Return' } })
    if (patch.kind !== 'ready') throw new Error(patch.kind)
    const html = htmlComponentRuntime.resolve(
      patch.source,
      { components: page.components, tokens: [], themes: [] },
      'rail',
    )
    expect(html).toContain(icon)
    expect(html).toContain('>Return</b>')
    expect(restingHtml(html, page.components)).toBe(patch.source)
  }
})

it('rejects unknown, duplicate or structural fills on a template child', () => {
  for (const fill of [
    'Unnamed',
    iconFill + iconFill,
    iconFill.replace('icon', 'missing'),
    iconFill.replace('slot=', 'class="x" slot='),
    iconFill.replace('<i ', '<i data-doop-instance="other" '),
    iconFill.replace('</template>', use + '</template>'),
    iconFill.replace('</template>', iconFill + '</template>'),
  ]) {
    const page = railPage(fill)
    expect(preparePropertyEdit(page, { ...nested, expectedValue: 'Back' }).kind).toBe('conflict')
    expect(
      preparePropertyEdit(page, {
        ...command,
        componentId: card.id,
        revision: card.rev,
        instanceId: parent.instanceId,
        expected: { kind: 'literal', value: 'Card' },
        expectedValue: 'Card',
      }).kind,
    ).toBe('unsupported')
  }
})

it('preserves older full replacements and never assumes that missing props inherit', () => {
  const configured = {
    ...card,
    template: card.template.replace(child, child.replace('component=', 'label="Continue" component=')),
  }
  const components = [configured, button]
  const source = restingHtml(
    outer.replace(
      '></doop-use>',
      ` overrides="${escapeAttr('{"action":{"use":{"props":{"tone":"blue"}}}}')}"></doop-use>`,
    ),
    components,
  )
  const html = htmlComponentRuntime.resolve(source, { components, tokens: [], themes: [] }, 'legacy')
  expect(html).toContain('data-tone="blue"')
  expect(html).not.toContain('Continue')
  expect(restingHtml(html, components)).toBe(source)
  expect(preparePropertyEdit({ ...cards, components, source }, nested).kind).toBe('unsupported')
})

it('pins a grandchild and removes only its assignment when its container and sibling changed', () => {
  const page = shelves()
  const pinned = preparePropertyEdit(page, deep)
  if (pinned.kind !== 'ready') throw new Error(pinned.kind)
  expect(pinned.source).toBe(shelves('{"item":{"use":{"parts":{"action":{"use":{"props":{"label":"Buy"}}}}}}}').source)
  expect(pinned.inverse).toMatchObject({ parent: deep.parent })
  const undo = { ...command, ...pinned.inverse }
  expect(preparePropertyEdit({ ...page, source: pinned.source }, undo)).toMatchObject({
    kind: 'ready',
    source: page.source,
  })
  const changed = shelves(
    '{"item":{"use":{"parts":{"action":{"use":{"props":{"label":"Buy"}}},"second":{"use":{"props":{"label":"Other"}}}},"props":{"label":"New title"}}}}',
  )
  const result = preparePropertyEdit(changed, undo)
  if (result.kind !== 'ready') throw new Error(result.kind)
  expect(result.source).toBe(
    shelves('{"item":{"use":{"parts":{"second":{"use":{"props":{"label":"Other"}}}},"props":{"label":"New title"}}}}')
      .source,
  )
  const view = htmlComponentRuntime.resolve(
    result.source,
    { components: page.components, themes: [], tokens: [] },
    'shelf',
  )
  expect(view).toContain('>New title</b>')
  expect(view).toContain('>Other</button>')
  expect(restingHtml(view, page.components)).toBe(result.source)
})

it('follows swaps below the root and retains them after clearing the last pin', () => {
  const replaced = (swap: string) =>
    shelves(JSON.stringify({ item: { use: { parts: { action: { swap, use: {} } } } } }))
  const page = replaced(link.id)
  expect(preparePropertyEdit(page, deep).kind).toBe('conflict')
  const pin = preparePropertyEdit(page, { ...deep, componentId: link.id, revision: link.rev, expectedValue: 'Follow' })
  if (pin.kind !== 'ready') throw new Error(pin.kind)
  expect(pin.required).toEqual(expect.arrayContaining(page.components))
  const view = htmlComponentRuntime.resolve(
    pin.source,
    { components: page.components, themes: [], tokens: [] },
    'shelf',
  )
  expect(view).toContain('>Buy</a>')
  expect(restingHtml(view, page.components)).toBe(pin.source)
  expect(preparePropertyEdit({ ...page, source: pin.source }, { ...command, ...pin.inverse })).toMatchObject({
    kind: 'ready',
    source: page.source,
  })
  const other = {
    ...nested,
    parent: { ...parent, instanceId: 'ghi789' },
    instanceId: nestedInstanceId('ghi789', 'action'),
  }
  for (const swap of ['missing', card.id, shelf.id])
    expect(preparePropertyEdit(replaced(swap), other).kind).toBe('ready')
})

it('rejects stale or ambiguous intermediate owners and excessive paths', () => {
  const page = shelves()
  for (const change of [{ revision: 1 }, { instanceId: 'abc123' }, { componentId: link.id }, { part: 'second' }])
    expect(
      preparePropertyEdit(page, { ...deep, parent: { ...container, through: [{ ...item, ...change }] } }).kind,
    ).toBe('conflict')
  for (const through of [[], Array.from({ length: 7 }, () => ({ ...item })), [{ ...item, slotName: 'body' }]])
    expect(preparePropertyEdit(page, { ...deep, parent: { ...container, through } }).kind).toBe('invalid')
  expect(preparePropertyEdit(page, { ...deep, parent: { ...deep.parent, slotName: 'body' } }).kind).toBe('conflict')
  const duplicate = restingHtml(page.source.replace('ghi789', item.instanceId), page.components)
  expect(preparePropertyEdit({ ...page, source: duplicate }, deep).kind).toBe('conflict')
  for (const nested of [
    '{}',
    '{"action":{"use":{}}}',
    '{"action":{"use":{"props":{}}}}',
    '{"other":{"use":{"props":{"label":"x"}}}}',
    '{"action":{"use":{"parts":'.repeat(200) + '{}' + '}}}'.repeat(200),
  ])
    expect(preparePropertyEdit(shelves(`{"item":{"use":{"parts":${nested}}}}`), deep).kind).toBe('unsupported')
})

it('keeps part text and local styles through a swapped, nested edit, compaction and undo', () => {
  const decorated = {
    ...card,
    template: card.template.replace(
      '</section>',
      '<span data-doop-part="note" style="font-weight: bold">Note</span></section>',
    ),
  }
  const components = [shelf, decorated, button, link]
  const page = {
    ...shelves(
      '{"item":{"use":{"parts":{"action":{"swap":"clink00001","use":{"parts":{"root":{"style":{"color":"blue"}}}}},"note":{"style":{"font-weight":null},"text":"Before & after"},"title":{"style":{"color":"red"}}}}}}',
    ),
    components,
  }
  const pin = preparePropertyEdit(page, { ...deep, componentId: link.id, revision: link.rev, expectedValue: 'Follow' })
  if (pin.kind !== 'ready') throw new Error(pin.kind)
  const view = htmlComponentRuntime.resolve(pin.source, { components, themes: [], tokens: [] }, 'shelf')
  expect(view).toContain('style="color: blue"')
  expect(view).toContain('style="color: red"')
  expect(view).toContain('>Before &amp; after</span>')
  expect(view).toContain('>Buy</a>')
  expect(restingHtml(view, components)).toBe(pin.source)
  const newer = (source: string) => restingHtml(source.replace('blue', 'green'), components)
  expect(preparePropertyEdit({ ...page, source: newer(pin.source) }, { ...command, ...pin.inverse })).toMatchObject({
    kind: 'ready',
    source: newer(page.source),
  })
})

it('rejects part overrides that can mask a binding, replace descendants or lose fields', () => {
  const components = [
    shelf,
    {
      ...card,
      template: card.template.replace(
        '</section>',
        '<span data-doop-part="color" data-doop-prop="style.color:label"></span><span data-doop-if="active" data-doop-part="flag"></span></section>',
      ),
    },
    button,
  ]
  for (const raw of [
    '{"title":{"text":""}}',
    '{"color":{"style":{"color":"red"}}}',
    '{"flag":{"text":"Hello"}}',
    '{"root":{"text":"Erased"}}',
    '{"action":{"style":{"color":"red"}}}',
    '{"missing":{"style":{"color":"red"}}}',
    '{"title":{"html":"<b>Oops</b>"}}',
    '{"title":{"style":{"color":null}}}',
    '{"title":{"style":{"color":42}}}',
    '{"title":{"attrs":{"data-doop-id":"abc123"}}}',
    '{"title":{"attrs":{"style":"color: red"}}}',
    '{"title":{"style":{"color":"blue"},"tag":"i"}}',
    '{"title":{"style":{}}}',
    '{"title":{"style":{"__proto__":"red"}}}',
  ]) {
    const page = shelves(`{"item":{"use":{"parts":${raw}}}}`)
    expect(preparePropertyEdit({ ...page, components }, deep).kind, raw).toBe('unsupported')
  }
})

const panel = {
  ...card,
  id: 'cpanel0001',
  name: 'Panel',
  template:
    '<section data-doop-part="root"><i data-doop-part="left" data-doop-slot="icon"></i><i data-doop-part="right" data-doop-slot="extra"></i></section>',
  slots: [
    { name: 'icon', suggested: [] },
    { name: 'extra', suggested: [] },
  ],
}
const position = { componentId: panel.id, revision: panel.rev, instanceId: 'def456', part: 'left', slotName: 'icon' }
const placed = { ...command, parent: position }
const linkUse = use.replace('abc123', 'ghi789').replace(button.id, link.id)
const iconSlot = (content: string) => slotFill('icon', 'left', content)
const extraSlot = (content: string) => slotFill('extra', 'right', content)
const panelUse = (inner: string, fill = iconSlot) =>
  `<doop-use component="${panel.id}" id="def456">${fill(`<span>Before</span><b>${inner}</b>${linkUse}`)}</doop-use>`
const filled = {
  ...snapshot,
  components: [panel, button, link],
  source: restingHtml(prefix + panelUse(use), [panel, button, link]),
}

it('keeps standalone and directly placed siblings editable across nested slot fills', () => {
  const row = {
    ...panel,
    id: 'crow000001',
    name: 'Row',
    template: '<span data-doop-part="root"><i data-doop-part="left" data-doop-slot="icon"></i></span>',
    slots: [{ name: 'icon', suggested: [] }],
  }
  const components = [...filled.components, row]
  const nested = (fill: string) => `<doop-use component="${row.id}" id="row123">${fill}</doop-use>`
  const accessory = linkUse.replace('ghi789', 'acc123')
  const body = iconSlot(accessory)
  const page = (branch: string, inside: boolean) => {
    const owner = panelUse(inside ? use : '').replace('<template', extraSlot(branch) + '<template')
    return { ...snapshot, components, source: restingHtml(prefix + owner + (inside ? '' : use), components) }
  }
  for (const inside of [true, false]) {
    for (const fill of [iconSlot(''), body]) {
      const start = page(nested(fill), inside)
      const { property: _property, ...base } = inside ? placed : command
      const style = {
        ...base,
        type: 'set-component-part-field',
        part: 'root',
        field: { style: 'opacity' },
        expectedValue: null,
        next: { kind: 'literal', value: '0.8' },
      }
      const label = { ...(inside ? placed : command), next: { kind: 'literal', value: 'My button' } }
      const patch = preparePropertyEdit(start, label)
      if (patch.kind !== 'ready') throw new Error(patch.kind)
      const result = preparePropertyEdit({ ...start, source: patch.source }, style)
      if (result.kind !== 'ready') throw new Error(result.kind)
      expect(result.required).toEqual(inside ? expect.arrayContaining(components) : [button])
      expect(result.source).toContain(nested(fill))
      const view = htmlComponentRuntime.resolve(result.source, { components, tokens: [], themes: [] }, 'nested slots')
      expect(view).toContain('>My button</button>')
      expect(view).toContain('opacity: 0.8')
      expect(restingHtml(view, components)).toBe(result.source)
      const saved = { ...start, source: result.source }
      expect(preparePropertyEdit(saved, style).kind).toBe('conflict')
      expect(preparePropertyEdit(saved, { ...style, ...result.inverse })).toMatchObject({
        kind: 'ready',
        source: patch.source,
      })
    }
    const unchanged = page(nested(''), inside)
    const result = preparePropertyEdit(unchanged, inside ? placed : command)
    if (result.kind !== 'ready') throw new Error(result.kind)
    expect(result.source).toContain(nested(''))
    const duplicate = page(nested(body.replace('acc123', command.instanceId)), inside)
    expect(preparePropertyEdit(duplicate, inside ? placed : command).kind).toBe('conflict')
    const invalid = page(nested(slotFill('unknown', undefined, accessory)), inside)
    expect(preparePropertyEdit(invalid, inside ? placed : command).kind).toBe(inside ? 'unsupported' : 'ready')
  }
  // An inner slot can share the outer slot's name. It cannot be addressed as a direct placement.
  const deep = page(nested(body), true)
  const forged = { ...placed, instanceId: 'acc123', componentId: link.id, revision: link.rev, expectedValue: 'Follow' }
  expect(preparePropertyEdit(deep, forged).kind).toBe('conflict')
  const step = { instanceId: 'row123', componentId: row.id, revision: row.rev, slotName: 'icon', part: 'left' }
  const parent = { ...position, part: 'right', slotName: 'extra', through: [step] }
  const edit = { ...forged, parent, next: { kind: 'literal', value: 'Deep link' } }
  const patch = preparePropertyEdit(deep, edit)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  expect(patch.source).toBe(deep.source.replace('id="acc123"', 'id="acc123" label="Deep link"'))
  const view = htmlComponentRuntime.resolve(patch.source, { components, tokens: [], themes: [] }, 'deep')
  expect(view).toContain('>Deep link</a>')
  expect(restingHtml(view, components)).toBe(patch.source)
  expect(preparePropertyEdit({ ...deep, source: patch.source }, { ...command, ...patch.inverse })).toMatchObject({
    kind: 'ready',
    source: deep.source,
  })
  for (const stale of [{ revision: 0 }, { part: 'right' }, { slotName: 'other' }, { instanceId: 'ghi789' }]) {
    expect(preparePropertyEdit(deep, { ...edit, parent: { ...parent, through: [{ ...step, ...stale }] } }).kind).toBe(
      'conflict',
    )
  }
  const missing = page(nested(body.replace(link.id, 'missing')), true)
  expect(preparePropertyEdit(missing, placed).kind).toBe('unsupported')
})

it('stores a keyed child pin on the innermost placement and publishes the outer owner', () => {
  const components = [...filled.components, card]
  const inner = outer.replace(parent.instanceId, 'row123')
  const source = restingHtml(panelUse(inner), components)
  const page = { ...snapshot, components, source }
  const owner = { ...parent, instanceId: 'row123' }
  const edit = {
    ...nested,
    parent: { ...position, through: [owner] },
    instanceId: nestedInstanceId(owner.instanceId, owner.part),
    next: { kind: 'literal', value: 'Only here' },
  }
  const patch = preparePropertyEdit(page, edit)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  expect(patch.references.get(position.instanceId)).toEqual({ before: source, after: patch.source })
  expect(patch.source).toContain('id="row123" label="Card" overrides=')
  const view = htmlComponentRuntime.resolve(patch.source, { components, tokens: [], themes: [] }, 'placed child')
  expect(view.match(/>Only here<\/button>/g)).toHaveLength(1)
  expect(restingHtml(view, components)).toBe(patch.source)
  expect(preparePropertyEdit({ ...page, source: patch.source }, { ...command, ...patch.inverse })).toMatchObject({
    kind: 'ready',
    source,
  })
  const moved = restingHtml(panelUse(inner, extraSlot), components)
  expect(preparePropertyEdit({ ...page, source: moved }, edit).kind).toBe('conflict')
})

it('edits a row and its sibling without replacing a default or explicitly filled icon', () => {
  const icon = child.replace('></doop-use>', ' label="Stamp"></doop-use>')
  const row = {
    ...panel,
    template: panel.template
      .replace('slot="icon"></i>', `slot="icon">${icon}</i>`)
      .replace('</section>', '<b data-doop-part="title" data-doop-prop="label">Title</b></section>'),
  }
  const components = [row, button, link]
  const owner = `<doop-use component="${row.id}" id="def456">`
  const edit = {
    ...command,
    componentId: row.id,
    revision: row.rev,
    instanceId: position.instanceId,
    expectedValue: 'Title',
  }
  const { property: _property, ...target } = edit
  const style = {
    ...target,
    type: 'set-component-part-field',
    part: 'root',
    field: { style: 'opacity' },
    expectedValue: null,
    next: { kind: 'literal', value: '0.8' },
  }
  for (const fill of ['', iconSlot(use.replace('></doop-use>', ' label="Stamp"></doop-use>'))]) {
    const source = restingHtml(prefix + owner + fill + '</doop-use>' + linkUse, components)
    const page = { ...snapshot, source, components }
    const siblingEdit = {
      ...command,
      instanceId: 'ghi789',
      componentId: link.id,
      revision: link.rev,
      expectedValue: 'Follow',
    }
    for (const change of [edit, style, siblingEdit]) {
      const result = preparePropertyEdit(page, change)
      if (result.kind !== 'ready') throw new Error(result.kind)
      const view = (defs: typeof components) =>
        htmlComponentRuntime.resolve(result.source, { components: defs, tokens: [], themes: [] }, 'slots')
      const html = view(components)
      expect(html).toContain('>Stamp</button>')
      expect(restingHtml(html, components)).toBe(result.source)
      const next = { ...row, rev: row.rev + 1, template: row.template.replace('Stamp', 'Star') }
      expect(view([next, button, link])).toContain(fill ? '>Stamp</button>' : '>Star</button>')
      expect(preparePropertyEdit({ ...page, source: result.source }, { ...change, ...result.inverse })).toMatchObject({
        kind: 'ready',
        source,
      })
    }
  }
})

it('edits just the slotted reference but compares the whole owner for live publication', () => {
  const resources = { components: filled.components, themes: [], tokens: [] }
  for (const value of ['Buy', '', 'Buy & save', 'Buy\nnow']) {
    const next = { kind: 'literal', value }
    const patch = preparePropertyEdit(filled, { ...placed, next })
    if (patch.kind !== 'ready') throw new Error(patch.kind)
    const changed = use.replace('></doop-use>', ` label="${escapeAttr(value)}"></doop-use>`)
    expect(patch.source).toBe(prefix + panelUse(changed))
    expect(patch.references.get(position.instanceId)).toEqual({ before: panelUse(use), after: panelUse(changed) })
    expect(patch.required).toEqual(expect.arrayContaining(filled.components))
    const view = htmlComponentRuntime.resolve(patch.source, resources, 'slot')
    expect(view).toContain(`>${escapeAttr(value)}</button>`)
    expect(view).toContain('>Follow</a>')
    expect(restingHtml(view, filled.components)).toBe(patch.source)
    const latest = { ...filled, source: restingHtml(patch.source.replace('>Before<', '>After<'), filled.components) }
    expect(preparePropertyEdit(latest, { ...command, ...patch.inverse })).toMatchObject({
      kind: 'ready',
      source: filled.source.replace('>Before<', '>After<'),
    })
  }
})

it('refuses moved, duplicated, stale and ambiguous slot bindings and missing slot dependencies', () => {
  expect(preparePropertyEdit(filled, command).kind).toBe('conflict')
  for (const change of [{ instanceId: 'xxxxxx' }, { revision: 0 }, { part: 'right' }, { slotName: 'extra' }])
    expect(preparePropertyEdit(filled, { ...placed, parent: { ...position, ...change } }).kind).toBe('conflict')
  const changed = (html: string) =>
    preparePropertyEdit({ ...filled, source: restingHtml(html, filled.components) }, placed)
  for (const html of [
    panelUse(use, extraSlot),
    panelUse(use + use),
    panelUse(use) + use,
    panelUse(use.replace(button.id, link.id)),
  ])
    expect(changed(html).kind).toBe('conflict')
  for (const html of [
    panelUse(use.replace('id=', 'data-doop-id=')),
    panelUse(use.replace('id=', 'overrides="{}" id=')),
    panelUse('<select>' + use + '</select>'),
    panelUse('<template>' + use + '</template>'),
    panelUse(use.replace('</doop-use>', 'Inner</doop-use>')),
  ])
    expect(changed(html).kind).toBe('unsupported')
  expect(preparePropertyEdit({ ...filled, components: [panel, button] }, placed).kind).toBe('unsupported')
})

it('refuses slotted line endings the second HTML parse would change on edit or undo', () => {
  const entered = { kind: 'literal', value: 'Buy\r\nnow' }
  expect(preparePropertyEdit(filled, { ...placed, next: entered }).kind).toBe('unsupported')
  const source = restingHtml(
    prefix + panelUse(use.replace('></doop-use>', ' label="Buy&#13;\nnow"></doop-use>')),
    filled.components,
  )
  expect(
    preparePropertyEdit({ ...filled, source }, { ...placed, expected: entered, expectedValue: entered.value }).kind,
  ).toBe('unsupported')
})

it('rejects a direct target also present in a slot in either source order', () => {
  for (const html of [use + panelUse(use), panelUse(use) + use]) {
    const source = restingHtml(html, filled.components)
    expect(preparePropertyEdit({ ...filled, source }, command).kind).toBe('conflict')
  }
})

it('resets only a keyed part and refuses client restoration, stale observations and structural changes', () => {
  const page = shelves(
    '{"item":{"use":{"parts":{"action":{"swap":"clink00001","use":{"parts":{"root":{"style":{"color":"blue"}}},"props":{"label":"Go"}}},"title":{"style":{"color":"red"}}}}}}',
  )
  const reset = {
    type: 'reset-component-part',
    requestId: 'request-1',
    canvasId: page.canvasId,
    frameId: page.frameId,
    baseVersion: page.version,
    instanceId: deep.instanceId,
    componentId: link.id,
    revision: link.rev,
    parent: deep.parent,
    part: 'root',
    expectedPart: { style: { color: 'blue' } },
  }
  const patch = preparePropertyEdit(page, reset)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  const saved = shelves(
    '{"item":{"use":{"parts":{"action":{"swap":"clink00001","use":{"props":{"label":"Go"}}},"title":{"style":{"color":"red"}}}}}}',
  )
  expect(patch.source).toBe(saved.source)
  expect(patch.inverse).toMatchObject({ expectedPart: null, restorePart: reset.expectedPart, parent: deep.parent })
  expect(preparePropertyEdit(saved, reset).kind).toBe('conflict')
  expect(preparePropertyEdit(page, { ...reset, revision: 0 }).kind).toBe('conflict')
  expect(preparePropertyEdit(page, { ...reset, expectedPart: { style: { color: 'purple' } } }).kind).toBe('conflict')
  for (const change of [
    { restorePart: { text: 'No' } },
    { expectedPart: null },
    { expectedPart: { hidden: true } },
    { expectedPart: { swap: 'other' } },
    { expectedPart: { html: '<b>New</b>' } },
    { expectedPart: {} },
  ]) {
    expect(preparePropertyEdit(page, { ...reset, ...change }).kind).toBe('invalid')
  }
  const view = htmlComponentRuntime.resolve(
    patch.source,
    { components: page.components, themes: [], tokens: [] },
    'reset',
  )
  expect(view).toContain('>Go</a>')
  expect(view).toContain('style="color: red"')
  expect(view).not.toContain('blue')
  expect(restingHtml(view, page.components)).toBe(patch.source)
})

const whole = {
  type: 'reset-component-instance',
  requestId: 'server:' + Date.now() + ':instance',
  canvasId: snapshot.canvasId,
  frameId: snapshot.frameId,
  baseVersion: snapshot.version,
  instanceId: command.instanceId,
  componentId: button.id,
  revision: button.rev,
  expectedInstance: '{"props":{"label":"Buy"}}',
}

it('resets a whole reference or placed child without accepting client restoration or dropping unknown attributes', () => {
  const pinned = use.replace('></doop-use>', ' label="Buy"></doop-use>')
  for (const [page, input] of [
    [snapshot, whole],
    [filled, { ...whole, parent: position }],
  ] as const) {
    const source = restingHtml(page.source.replace(use, pinned), page.components)
    const result = preparePropertyEdit({ ...page, source }, input)
    expect(result).toMatchObject({
      kind: 'ready',
      source: page.source,
      inverse: { expectedInstance: '{}', restoreInstance: { props: { label: 'Buy' } } },
    })
    expect(preparePropertyEdit(page, input).kind).toBe('conflict')
    expect(preparePropertyEdit(page, { ...input, expectedInstance: '{}' })).toMatchObject({
      kind: 'unchanged',
      inverse: null,
    })
    for (const attr of ['class="x"', 'style="color: red"', 'tone="unknown"', 'other=""']) {
      const source = restingHtml(
        page.source.replace(use, pinned.replace(' label=', ' ' + attr + ' label=')),
        page.components,
      )
      expect(preparePropertyEdit({ ...page, source }, input).kind).not.toBe('ready')
    }
    for (const extra of [{ restoreInstance: {} }, { revisions: [] }, { part: 'title' }, { expectedInstance: {} }])
      expect(preparePropertyEdit(page, { ...input, ...extra }).kind).toBe('invalid')
  }
  expect(
    preparePropertyEdit(filled, {
      ...whole,
      componentId: panel.id,
      instanceId: position.instanceId,
      revision: panel.rev,
      expectedInstance: '{}',
    }).kind,
  ).toBe('unsupported')
})

it('resets a nested subtree, restoring both the removed swaps and empty pins only under their original definitions', () => {
  const expectedInstance =
    '{"parts":{"action":{"swap":"clink00001","use":{"props":{"label":""}}},"title":{"style":{"color":"red"}}},"props":{"label":"Card"}}'
  const page = shelves('{"item":{"use":' + expectedInstance + '}}')
  const open = (input: unknown) => {
    const request = propertyRequest('server', 'canvas', 'ada', input)
    if (request.kind !== 'request') throw new Error(request.kind)
    return request
  }
  const input = {
    ...whole,
    componentId: card.id,
    revision: card.rev,
    instanceId: item.instanceId,
    parent: container,
    expectedInstance,
  }
  const request = open(input)
  const patch = request.prepare(page)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  expect(patch.source).toBe(shelves().source)
  expect(patch.required).toContain(link)
  expect(request.prepare(shelves('{"item":{"use":' + expectedInstance.replace('red', 'green') + '}}')).kind).toBe(
    'conflict',
  )
  const receipt = request.receipt(patch, 21)
  const reverse = open({
    type: 'reverse-component-property',
    canvasId: 'canvas',
    frameId: 'frame',
    requestId: whole.requestId + '-undo',
    targetRequestId: whole.requestId,
  })
  const current = { ...page, version: 21, source: patch.source }
  const undo = reverse.prepare(current, receipt)
  if (undo.kind !== 'ready') throw new Error(undo.kind)
  expect(undo.source).toBe(page.source)
  expect(undo.required).toContain(link)
  const view = htmlComponentRuntime.resolve(
    undo.source,
    { components: page.components, themes: [], tokens: [] },
    'restored',
  )
  expect(restingHtml(view, page.components)).toBe(undo.source)
  for (const changed of [link, button]) {
    const components = page.components.map((def) => (def.id === changed.id ? { ...def, rev: def.rev + 1 } : def))
    expect(reverse.prepare({ ...current, components }, receipt).kind).toBe('conflict')
  }
  const newer = shelves('{"item":{"use":{"props":{"label":"New"}}}}')
  expect(reverse.prepare({ ...current, source: newer.source }, receipt).kind).toBe('conflict')
  const child = preparePropertyEdit(page, {
    ...whole,
    componentId: link.id,
    revision: link.rev,
    instanceId: deep.instanceId,
    parent: deep.parent,
    expectedInstance: '{"props":{"label":""}}',
  })
  expect(child).toMatchObject({
    kind: 'ready',
    source: shelves('{"item":{"use":' + expectedInstance.replace('{"props":{"label":""}}', '{}') + '}}').source,
  })
})

const swap = {
  ...whole,
  type: 'swap-component-child',
  parent,
  instanceId: nested.instanceId,
  expectedInstance: '{}',
  replacement: { componentId: link.id, revision: link.rev },
}

it('swaps one keyed child in place and drops the swap when returning to the template', () => {
  const page = { ...cards, components: replacements }
  const patch = preparePropertyEdit(page, swap)
  if (patch.kind !== 'ready') throw new Error(patch.kind)
  expect(patch.required).toEqual(expect.arrayContaining(replacements))
  expect(patch.source).toBe(swapped.source)
  expect(patch.inverse).toMatchObject({
    instanceId: nested.instanceId,
    componentId: link.id,
    revision: link.rev,
    replacement: { componentId: button.id, revision: button.rev },
    expectedInstance: '{}',
  })
  const view = htmlComponentRuntime.resolve(
    patch.source,
    { components: replacements, themes: [], tokens: [] },
    'swapped',
  )
  expect(view).toContain('>Follow</a>')
  expect(view).toContain(`data-doop-id="${nested.instanceId}"`)
  expect(restingHtml(view, replacements)).toBe(swapped.source)
  expect(preparePropertyEdit(swapped, swap).kind).toBe('conflict')
  const back = { ...swap, ...swap.replacement, replacement: { componentId: button.id, revision: button.rev } }
  expect(preparePropertyEdit(swapped, back)).toMatchObject({ kind: 'ready', source: cards.source })
  const before = shelves(
    '{"item":{"use":{"parts":{"action":{"use":{"props":{"label":"Buy"}}},"second":{"use":{"props":{"label":"Keep"}}}},"props":{"label":"Parent"}}}}',
  )
  const deepSwap = { ...swap, parent: deep.parent, instanceId: deep.instanceId }
  expect(preparePropertyEdit(before, deepSwap).kind).toBe('conflict')
  expect(preparePropertyEdit(before, { ...deepSwap, expectedInstance: whole.expectedInstance })).toMatchObject({
    kind: 'ready',
    source: shelves(
      '{"item":{"use":{"parts":{"action":{"swap":"clink00001","use":{}},"second":{"use":{"props":{"label":"Keep"}}}},"props":{"label":"Parent"}}}}',
    ).source,
  })
})

it('rejects unkeyed, stale, recursive and parser-displaced swaps and client restoration', () => {
  const page = { ...cards, components: replacements }
  for (const input of [
    { parent: undefined },
    { restoreInstance: {} },
    { type: 'reset-component-instance' },
    { replacement: { componentId: link.id } },
  ])
    expect(preparePropertyEdit(page, { ...swap, ...input }).kind).toBe('invalid')
  for (const input of [
    { parent: { ...parent, part: 'title' } },
    { revision: 0 },
    { replacement: { ...swap.replacement, revision: 0 } },
    { replacement: { ...swap.replacement, componentId: 'absent' } },
  ])
    expect(preparePropertyEdit(page, { ...swap, ...input }).kind).toBe('conflict')
  expect(preparePropertyEdit(filled, { ...swap, parent: position, instanceId: placed.instanceId }).kind).toBe(
    'unsupported',
  )
  for (const def of [
    button,
    card,
    panel,
    { ...link, status: 'deleted' as const },
    { ...link, template: '' },
    { ...link, template: '<span><doop-use component="cpanel0001" data-doop-part="nest"></doop-use></span>' },
  ]) {
    const components = [...cards.components, panel, def].filter((d, i, all) => all.indexOf(d) === i)
    expect(
      preparePropertyEdit({ ...page, components }, { ...swap, replacement: { componentId: def.id, revision: def.rev } })
        .kind,
    ).toBe('unsupported')
  }
  // A div closes an enclosing paragraph in HTML, even if its marker survives.
  const paragraph = { ...card, template: `<p data-doop-part="root">${child}</p>` }
  const block = { ...link, template: '<div data-doop-part="root">Block</div>' }
  expect(preparePropertyEdit({ ...page, components: [paragraph, button, block] }, swap).kind).toBe('unsupported')
})

const fieldEdit = {
  type: 'set-component-part-field',
  requestId: command.requestId,
  canvasId: command.canvasId,
  frameId: command.frameId,
  baseVersion: 20,
  componentId: card.id,
  revision: card.rev,
  instanceId: item.instanceId,
  parent: container,
  part: 'note',
  field: 'text',
  expected: { kind: 'inherit' },
  expectedValue: 'Note',
  next: { kind: 'literal', value: '<b>Tea & coffee</b>' },
}
const notes = {
  ...shelves(),
  components: [
    shelf,
    {
      ...card,
      template: card.template.replace(
        '</section>',
        '<span data-doop-part="note" style="color: red">Note</span></section>',
      ),
    },
    button,
    link,
  ],
}
const color = { ...fieldEdit, field: { style: 'color' }, expectedValue: 'red', next: { kind: 'remove' } }
it('edits one nested part field and preserves concurrent changes on the same part through undo and compaction', () => {
  const written = preparePropertyEdit(notes, fieldEdit)
  if (written.kind !== 'ready') throw new Error(written.kind)
  const changed = preparePropertyEdit({ ...notes, source: written.source, version: 21 }, color)
  if (changed.kind !== 'ready') throw new Error(changed.kind)
  const view = htmlComponentRuntime.resolve(
    changed.source,
    { components: notes.components, themes: [], tokens: [] },
    'shelf',
  )
  expect(view).toContain('<span data-doop-part="note">&lt;b&gt;Tea &amp; coffee&lt;/b&gt;</span>')
  expect(view).toContain('<span data-doop-part="note" style="color: red">Note</span>')
  expect(restingHtml(view, notes.components)).toBe(changed.source)
  const saved = { ...notes, source: changed.source, version: 22 }
  expect(preparePropertyEdit(saved, fieldEdit).kind).toBe('conflict')
  expect(preparePropertyEdit(saved, color).kind).toBe('conflict')
  const blank = preparePropertyEdit(saved, { ...fieldEdit, ...written.inverse, next: { kind: 'literal', value: '' } })
  if (blank.kind !== 'ready') throw new Error(blank.kind)
  expect(blank.source).toContain('&quot;text&quot;:&quot;&quot;')
  const restored = preparePropertyEdit({ ...saved, source: blank.source }, { ...fieldEdit, ...changed.inverse })
  if (restored.kind !== 'ready') throw new Error(restored.kind)
  expect(restored.source).toBe(shelves('{"item":{"use":{"parts":{"note":{"text":""}}}}}').source)
  const undo = preparePropertyEdit(
    { ...saved, source: restored.source },
    { ...fieldEdit, expected: { kind: 'literal', value: '' }, expectedValue: '', next: { kind: 'inherit' } },
  )
  expect(undo).toMatchObject({ kind: 'ready', source: notes.source })
})

it('requires one independent, lossless field with the observed value and assignment', () => {
  for (const change of [{ expectedValue: null }, { expected: { kind: 'literal', value: 'Note' } }, { revision: 0 }])
    expect(preparePropertyEdit(notes, { ...fieldEdit, ...change }).kind).toBe('conflict')
  for (const change of [
    { part: 'title' },
    { part: 'root' },
    { part: 'action' },
    { part: '__proto__' },
    { next: { kind: 'remove' } },
    { next: { kind: 'literal', value: 'Note' } },
  ])
    expect(preparePropertyEdit(notes, { ...fieldEdit, ...change }).kind).toBe('unsupported')
  for (const style of ['constructor', 'Color', 'color: blue', 'background;color'])
    expect(preparePropertyEdit(notes, { ...color, field: { style } }).kind).toBe('unsupported')
  for (const value of ['red', 'blue; padding: 3px', 'blue ', 'var(--color', ')(', '[', '"blue', '/*', ''])
    expect(preparePropertyEdit(notes, { ...color, next: { kind: 'literal', value } }).kind).toBe('unsupported')
  for (const change of [
    { next: null },
    { next: { kind: 'literal', value: '\0' } },
    { field: { style: 'color', text: '' } },
    { restorePart: { text: 'stale' } },
  ])
    expect(preparePropertyEdit(notes, { ...fieldEdit, ...change }).kind).toBe('invalid')
  const set = { ...color, next: { kind: 'literal', value: 'var(--accent, blue)' } }
  const saved = preparePropertyEdit(notes, set)
  if (saved.kind !== 'ready') throw new Error(saved.kind)
  expect(
    preparePropertyEdit(
      { ...notes, source: saved.source },
      { ...set, expected: set.next, expectedValue: set.next.value },
    ).kind,
  ).toBe('unchanged')
  expect(preparePropertyEdit({ ...notes, source: saved.source }, { ...set, ...saved.inverse })).toMatchObject({
    kind: 'ready',
    source: notes.source,
  })
})

it('refuses a style edit if rebuilding the declarations could change another field or mask the edit', () => {
  const padding = {
    ...color,
    field: { style: 'padding' },
    expectedValue: null,
    next: { kind: 'literal', value: '4px' },
  }
  const page = (style: string) => ({
    ...notes,
    components: notes.components.map((def) => ({ ...def, template: def.template.replace('color: red', style) })),
  })
  expect(preparePropertyEdit(page('color: red !important; color: blue'), padding).kind).toBe('unsupported')
  for (const style of [
    'color: red; COLOR: blue',
    'color: red; invalid',
    'color: red; /*x*/ padding-left: 1px',
    'padding-left: 1px',
    'padding-block: 1px',
    'all: unset',
  ])
    expect(preparePropertyEdit(page(style), padding).kind, style).toBe('unsupported')
  expect(preparePropertyEdit(page('padding: 2px'), { ...padding, field: { style: 'padding-left' } }).kind).toBe('ready')
  expect(preparePropertyEdit(page('font: 12px sans-serif'), { ...padding, field: { style: 'font-size' } }).kind).toBe(
    'ready',
  )
  expect(
    preparePropertyEdit(page('background: red'), {
      ...padding,
      field: { style: 'background-color' },
      next: { kind: 'literal', value: 'blue' },
    }).kind,
  ).toBe('ready')
  for (const [name, value, competing] of [
    ['background-size', 'cover', '-webkit-background-size: contain'],
    ['background-position', 'center', 'background-position-x: left'],
    ['background-repeat', 'no-repeat', 'background-repeat-y: repeat'],
    ['background-origin', 'content-box', 'all: unset'],
    ['background-clip', 'text', '-webkit-background-clip: padding-box'],
    ['background-attachment', 'fixed', 'all: unset'],
    ['background-blend-mode', 'multiply', 'all: unset'],
  ] as const) {
    const edit = { ...padding, field: { style: name }, next: { kind: 'literal', value } }
    expect(preparePropertyEdit(page('background: var(--surface)'), edit).kind, name).toBe('ready')
    expect(preparePropertyEdit(page(competing), edit).kind, name).toBe('unsupported')
  }
  for (const style of ['padding: 2px !important', 'padding-left: 1px; padding: 2px']) {
    expect(preparePropertyEdit(page(style), { ...padding, field: { style: 'padding-left' } }).kind).toBe('unsupported')
  }
  const withLeft = {
    ...notes,
    source: shelves('{"item":{"use":{"parts":{"note":{"style":{"padding-left":"1px"}}}}}}').source,
  }
  expect(preparePropertyEdit(withLeft, padding).kind).toBe('unsupported')
  expect(preparePropertyEdit(page('color: red; font-size: 16px;'), padding).kind).toBe('ready')
})

const slotDef = { ...panel, template: panel.template.replace('slot="icon"></i>', 'slot="icon">Default text</i>') }
const extra = extraSlot('<b>Keep this</b>' + linkUse)
const slotPage = (content?: string, def = slotDef) => {
  const source =
    prefix +
    '<doop-use component="' +
    panel.id +
    '" id="def456">' +
    extra +
    (content === undefined ? '' : iconSlot(content)) +
    '</doop-use>'
  return { ...snapshot, components: [def, link], source: restingHtml(source, [def, link]) }
}
const slotCommand = {
  ...position,
  type: 'set-component-slot-text',
  requestId: 'slot',
  canvasId: 'canvas',
  frameId: 'frame',
  baseVersion: 18,
  expectedText: 'Default text',
  next: 'Changed',
}

it('fills, changes and clears just one slot, preserving sibling references and exact whitespace', () => {
  const text = '  A\n" <b>&</b>\u00a0'
  const escaped = '  A\n" &lt;b&gt;&amp;&lt;/b&gt;&nbsp;'
  for (const [from, expectedText, next, to] of [
    [undefined, 'Default text', text, escaped],
    [escaped, text, '', ''],
    ['', '', 'Default text', undefined],
    ['', '', text, escaped],
  ] as const) {
    const page = slotPage(from)
    const changed = preparePropertyEdit(page, { ...slotCommand, expectedText, next })
    if (changed.kind !== 'ready') throw new Error(JSON.stringify(changed))
    expect(changed.source).toBe(slotPage(to).source)
    expect(changed.references.get(position.instanceId)).toEqual({
      before: page.source.slice(prefix.length),
      after: changed.source.slice(prefix.length),
    })
    const latest = {
      ...page,
      source: restingHtml(changed.source.replace('Keep this', 'Someone else'), page.components),
    }
    expect(preparePropertyEdit(latest, { ...slotCommand, ...changed.inverse })).toMatchObject({
      kind: 'ready',
      source: page.source.replace('Keep this', 'Someone else'),
    })
  }
  expect(preparePropertyEdit(slotPage(), { ...slotCommand, next: 'Default text' }).kind).toBe('unchanged')
})

it('refuses stale, lossy, rich or ambiguous slot writes, including invisible children', () => {
  for (const change of [{ expectedText: 'Bad' }, { slotName: 'other' }, { part: 'right' }, { revision: 0 }])
    expect(preparePropertyEdit(slotPage(), { ...slotCommand, ...change }).kind).toBe('conflict')
  expect(preparePropertyEdit(slotPage('Their text'), slotCommand).kind).toBe('conflict')
  for (const content of [
    '<b>Default text</b>',
    'Default text<!-- hidden -->',
    linkUse,
    'Default text',
    'Default&#13;text',
  ])
    expect(preparePropertyEdit(slotPage(content), slotCommand).kind).toBe('unsupported')
  for (const next of ['Default  text', 'a\rb'])
    expect(preparePropertyEdit(slotPage(), { ...slotCommand, next }).kind).toBe('unsupported')
  for (const template of [
    slotDef.template.replace('Default text', '<strong>Default text</strong>'),
    slotDef.template.replace('<i ', '<script ').replace('</i>', '</script>'),
  ])
    expect(preparePropertyEdit(slotPage(undefined, { ...slotDef, template }), slotCommand).kind).toBe('unsupported')
  for (const change of [{ next: '\0' }, { next: null }, { parent: position }, { html: '<b>hi</b>' }])
    expect(preparePropertyEdit(slotPage(), { ...slotCommand, ...change }).kind).toBe('invalid')
})

it('refuses a slot edit if a sibling would lose its explicit fill or exact content on save', () => {
  const def = { ...slotDef, template: slotDef.template.replace('slot="extra"></i>', 'slot="extra">Other text</i>') }
  const page = slotPage(undefined, def)
  for (const content of ['Other  text', 'Other text']) {
    const source = restingHtml(page.source.replace(extra, extraSlot(content)), page.components)
    expect(preparePropertyEdit({ ...page, source }, slotCommand).kind).toBe('unsupported')
  }
})

const batchOf = (changes: object[]) => ({
  type: 'edit-component-batch',
  requestId: 'batch',
  canvasId: snapshot.canvasId,
  frameId: snapshot.frameId,
  baseVersion: snapshot.version,
  changes,
})
const buttonEdit = {
  type: command.type,
  componentId: button.id,
  revision: button.rev,
  instanceId: nested.instanceId,
  parent,
  property: 'label',
  expected: command.expected,
  expectedValue: 'Buy',
  next: { kind: 'literal', value: 'Subscribe' },
}
const cardEdit = {
  type: command.type,
  componentId: card.id,
  revision: card.rev,
  instanceId: parent.instanceId,
  property: 'label',
  expected: { kind: 'literal', value: 'Card' },
  expectedValue: 'Card',
  next: { kind: 'literal', value: 'New' },
}

it('stages one publication per affected outer reference and reverses the changed entries in reverse order', () => {
  const other = { ...cardEdit, instanceId: 'ghi789' }
  const unchanged = {
    ...buttonEdit,
    parent: { ...parent, part: 'second' },
    instanceId: nestedInstanceId(parent.instanceId, 'second'),
    next: command.expected,
  }
  const prepared = preparePropertyEdit(cards, batchOf([buttonEdit, other, cardEdit, unchanged]))
  if (prepared.kind !== 'ready') throw new Error(JSON.stringify(prepared))
  expect(prepared.references.size).toBe(2)
  const first = prepared.references.get(parent.instanceId)!
  const second = prepared.references.get(other.instanceId)!
  expect(first.before).toBe(outer)
  expect(first.after).toContain('Subscribe')
  expect(first.after).toContain('label="New"')
  expect(second.before).toBe(sibling)
  expect(prepared.source).toBe(prefix + first.after + second.after)
  expect(prepared.inverse).toMatchObject({
    changes: [
      { instanceId: cardEdit.instanceId },
      { instanceId: other.instanceId },
      { instanceId: buttonEdit.instanceId },
    ],
  })
  expect(prepared.required).toHaveLength(2)
  const noChange = preparePropertyEdit(cards, batchOf([unchanged, { ...cardEdit, next: cardEdit.expected }]))
  expect(noChange).toMatchObject({ kind: 'unchanged', inverse: null, source: cards.source })
})

it('refuses duplicate targets, overlapping structural changes, nested envelopes and a stale final binding', () => {
  const reset = {
    type: 'reset-component-instance',
    componentId: card.id,
    revision: card.rev,
    instanceId: cardEdit.instanceId,
    expectedInstance: '{}',
  }
  for (const changes of [
    [],
    [cardEdit],
    Array.from({ length: 21 }, () => ({ ...cardEdit })),
    [buttonEdit, buttonEdit],
    [cardEdit, { ...buttonEdit, requestId: 'second' }],
    [cardEdit, batchOf([cardEdit, buttonEdit])],
    [reset, buttonEdit],
    [buttonEdit, reset],
    [cardEdit, { ...buttonEdit, restorePart: { text: 'x' } }],
  ]) {
    expect(preparePropertyEdit(cards, batchOf(changes)).kind).toBe('invalid')
  }
  expect(preparePropertyEdit(cards, batchOf([buttonEdit, { ...cardEdit, expectedValue: 'Stale' }])).kind).toBe(
    'conflict',
  )
  expect(preparePropertyEdit(cards, batchOf([buttonEdit, { ...cardEdit, instanceId: 'xxxxxx' }])).kind).toBe('conflict')
})

const detachCommand = {
  type: 'detach-component-instance',
  requestId: 'server:' + Date.now() + ':detach',
  canvasId: cards.canvasId,
  frameId: cards.frameId,
  componentId: card.id,
  revision: card.rev,
  instanceId: parent.instanceId,
  baseVersion: cards.version,
}
function detachRequest(input: object) {
  const req = propertyRequest('server', cards.canvasId, 'ada', input)
  if (req.kind !== 'request') throw new Error(req.kind)
  return req
}

it('detaches just one outer link, freezes its stylesheet, and keeps keyed children linked and editable', () => {
  const defs = [
    { ...card, css: '[data-doop-instance="card"] b {color:red}', head: ['<link rel="stylesheet" href="/type.css">'] },
    button,
  ]
  const page = {
    ...cards,
    components: defs,
    source: restingHtml(
      '<!doctype html><html><head><title>Title</title></head><body>' + cards.source + '</body></html>',
      defs,
    ),
  }
  const detach = detachRequest(detachCommand)
  const patch = detach.prepare(page)
  if (patch.kind !== 'ready') throw new Error(JSON.stringify(patch))
  expect(patch.source).toContain('data-doop-detached-from="card.2"')
  expect(patch.source).toContain('[data-doop-detached-from="card.2"] b {color:red}')
  expect(patch.source).toContain('<link rel="stylesheet" href="/type.css">')
  expect(patch.source).toContain(sibling)
  expect(patch.source).toContain(use.replace('abc123', nested.instanceId))
  expect(patch.source).not.toContain('data-doop-part=')
  const detached = { ...page, source: patch.source, version: page.version + 1 }
  const child = preparePropertyEdit(detached, { ...command, instanceId: nested.instanceId })
  if (child.kind !== 'ready') throw new Error(child.kind)
  const prior = detach.receipt(patch, detached.version)
  const undo = detachRequest({
    type: 'reverse-component-property',
    requestId: detachCommand.requestId + 'undo',
    canvasId: page.canvasId,
    frameId: page.frameId,
    targetRequestId: detachCommand.requestId,
  })
  expect(undo.prepare({ ...detached, source: child.source }, prior).kind).toBe('conflict')
  for (const change of [
    patch.source.replace('color:red', 'color:blue'),
    patch.source.replace('>Card<', '>Edited<'),
    patch.source.replace(
      '</body>',
      '<section data-doop-id="xxxxxx" data-doop-detached-from="card.2"></section></body>',
    ),
  ]) {
    expect(undo.prepare({ ...detached, source: restingHtml(change, defs) }, prior).kind).toBe('conflict')
  }
  const latest = { ...detached, source: restingHtml(patch.source.replace('Buy &amp; sell', 'Unrelated'), defs) }
  const restored = undo.prepare(latest, prior)
  expect(restored).toMatchObject({ kind: 'ready', source: page.source.replace('Buy &amp; sell', 'Unrelated') })
})

const marked = { attrs: { 'data-doop-text': '' } }

/** A button whose text was edited on the canvas, which leaves a mark on the edited part. */
function editedText(parts: object, mainMark = '') {
  const def = {
    ...button,
    template:
      '<button data-doop-part="root" style="color: red"><span data-doop-part="title" data-doop-prop="label"' +
      `${mainMark}><i data-doop-part="words">Buy</i></span></button>`,
  }
  const ref = use.replace('></doop-use>', ` overrides="${escapeAttr(JSON.stringify(parts))}"></doop-use>`)
  return { ...snapshot, source: restingHtml(prefix, [def]).concat(ref) as typeof snapshot.source, components: [def] }
}
const undoOf = (requestId: string) =>
  detachRequest({
    type: 'reverse-component-property',
    requestId: requestId + 'undo',
    targetRequestId: requestId,
    canvasId: snapshot.canvasId,
    frameId: snapshot.frameId,
  })

it('detaches an instance whose overrides only repeat its main, and undo gives back the exact reference', () => {
  const detach = detachRequest({
    ...detachCommand,
    componentId: button.id,
    revision: button.rev,
    instanceId: command.instanceId,
  })
  for (const page of [
    editedText({ title: marked }, ' data-doop-text=""'),
    editedText({ root: { style: { color: 'red' } } }),
    editedText({ root: { style: { color: 'red', opacity: '0.5' } }, title: marked }, ' data-doop-text=""'),
  ]) {
    const patch = detach.prepare(page)
    if (patch.kind !== 'ready') throw new Error(JSON.stringify(patch))
    expect(patch.source).toContain('data-doop-detached-from="cbutton001.4"')
    expect(patch.source).not.toContain('<doop-use')
    expect(patch.source.includes('opacity')).toBe(page.source.includes('opacity'))
    const restored = undoOf(detachCommand.requestId).prepare(
      { ...page, source: patch.source, version: page.version + 1 },
      detach.receipt(patch, page.version + 1),
    )
    expect(restored).toMatchObject({ kind: 'ready', source: page.source })
  }
})

it('styles and resets an instance whose text was edited, whether or not its main has the text mark too', () => {
  const { property: _property, ...base } = command
  for (const mainMark of ['', ' data-doop-text=""']) {
    const page = editedText({ title: marked }, mainMark)
    for (const part of ['root', 'title']) {
      const opacity = {
        ...base,
        type: 'set-component-part-field',
        part,
        field: { style: 'opacity' },
        expectedValue: null,
        next: { kind: 'literal', value: '0.5' },
      }
      const styled = preparePropertyEdit(page, opacity)
      if (styled.kind !== 'ready') throw new Error(JSON.stringify(styled))
      expect(styled.source).toContain(escapeAttr('"style":{"opacity":"0.5"}'))
      expect(styled.source).toContain('data-doop-text')
      expect(preparePropertyEdit({ ...page, source: styled.source }, { ...opacity, ...styled.inverse })).toMatchObject({
        kind: 'ready',
        source: page.source,
      })
    }
    const reset = detachRequest({
      type: 'reset-component-instance',
      requestId: detachCommand.requestId + 'reset',
      canvasId: page.canvasId,
      frameId: page.frameId,
      componentId: button.id,
      revision: button.rev,
      instanceId: command.instanceId,
      baseVersion: page.version,
      expectedInstance: JSON.stringify({ parts: { title: marked } }),
    })
    const cleared = reset.prepare(page)
    if (cleared.kind !== 'ready') throw new Error(JSON.stringify(cleared))
    expect(cleared.source).toBe(prefix + use)
    const after = { ...page, source: cleared.source, version: page.version + 1 }
    expect(
      undoOf(detachCommand.requestId + 'reset').prepare(after, reset.receipt(cleared, after.version)),
    ).toMatchObject({ kind: 'ready', source: page.source })
  }
})

it('detaches a slot owner without stripping the IDs or assignments of placed components', () => {
  const request = detachRequest({ ...detachCommand, componentId: panel.id, revision: panel.rev })
  const result = request.prepare(filled)
  if (result.kind !== 'ready') throw new Error(JSON.stringify(result))
  expect(result.source).toContain(use)
  expect(result.source).toContain(linkUse)
  expect(result.source).toContain('<span>Before</span>')
  expect(result.source).not.toContain('data-doop-slot')
  expect(preparePropertyEdit({ ...filled, source: result.source }, command).kind).toBe('ready')
})

it('rejects stale frame versions, ambiguous IDs, forged detach reversals, and nested targets', () => {
  const detach = detachRequest(detachCommand)
  expect(detach.prepare({ ...cards, version: 21 }).kind).toBe('conflict')
  expect(detach.prepare({ ...cards, source: restingHtml(outer + outer, cards.components) }).kind).toBe('conflict')
  for (const change of [{ revision: 1 }, { componentId: button.id }, { instanceId: nested.instanceId }]) {
    expect(detachRequest({ ...detachCommand, ...change }).prepare(cards).kind).toBe('conflict')
  }
  for (const change of [{ parent }, { restore: {} }, { reference: outer }, { source: '' }]) {
    expect(propertyRequest('server', 'canvas', 'ada', { ...detachCommand, ...change }).kind).toBe('invalid')
  }
})

const clearOwner = {
  ...detachCommand,
  type: 'reset-component-slot-owner',
  componentId: panel.id,
  revision: panel.rev,
  requestId: 'server:' + Date.now() + ':slots',
}

it('resets and restores a whole slot owner including markup and independent placed children', () => {
  const reset = detachRequest(clearOwner)
  const changed = reset.prepare(filled)
  if (changed.kind !== 'ready') throw new Error(JSON.stringify(changed))
  expect(changed.source).toBe(prefix + '<doop-use component="' + panel.id + '" id="def456"></doop-use>')
  expect(changed.required).toEqual(expect.arrayContaining(filled.components))
  const after = { ...filled, source: changed.source, version: 21 }
  const saved = reset.receipt(changed, 21)
  const reverse = detachRequest({
    type: 'reverse-component-property',
    requestId: clearOwner.requestId + 'undo',
    targetRequestId: clearOwner.requestId,
    canvasId: cards.canvasId,
    frameId: cards.frameId,
  })
  expect(reverse.prepare(after, saved)).toMatchObject({ kind: 'ready', source: filled.source })
  const untouched = detachRequest({ ...clearOwner, baseVersion: 21 }).prepare(after)
  expect(untouched).toMatchObject({ kind: 'unchanged', inverse: null })
  for (const html of [
    changed.source + use,
    changed.source + linkUse,
    changed.source + '<span data-doop-id="abc123">Claimed</span>',
    changed.source.replace('></doop-use>', '><template slot="icon">Other</template></doop-use>'),
  ]) {
    expect(reverse.prepare({ ...after, source: restingHtml(html, filled.components) }, saved).kind).toBe('conflict')
  }
  const updated = filled.components.map((def) => (def.id === button.id ? { ...def, rev: def.rev + 1 } : def))
  expect(reverse.prepare({ ...after, components: updated }, saved).kind).toBe('conflict')
  const headingBefore = '<h1>New</h1>'
  const moved = { ...after, source: restingHtml(headingBefore + after.source, after.components) }
  expect(reverse.prepare(moved, saved)).toMatchObject({ kind: 'ready', source: headingBefore + filled.source })
})

it('requires a current frame and a direct slot owner and refuses client-supplied restores', () => {
  expect(detachRequest({ ...clearOwner, baseVersion: 19 }).prepare(filled).kind).toBe('conflict')
  expect(detachRequest({ ...detachCommand, type: clearOwner.type }).prepare(cards).kind).toBe('unsupported')
  expect(
    detachRequest({
      ...clearOwner,
      componentId: button.id,
      revision: button.rev,
      instanceId: command.instanceId,
    }).prepare(filled).kind,
  ).toBe('conflict')
  for (const extra of [{ reference: filled.source }, { restore: true }, { parent: position }]) {
    expect(propertyRequest('server', 'canvas', 'ada', { ...clearOwner, ...extra }).kind).toBe('invalid')
  }
})

it('locks hidden swap definitions and their children and checks both before slot reset undo', () => {
  const owner = { ...panel, template: panel.template.replace('</section>', child + '</section>') }
  const icon = { ...button, id: 'cicon00001', name: 'Icon' }
  const swapped = { ...link, template: link.template.replace('</a>', child.replace(button.id, icon.id) + '</a>') }
  const components = [owner, button, swapped, icon]
  const overrides = escapeAttr(
    JSON.stringify({ action: { hidden: true, swap: link.id, use: { props: { label: 'Pinned' } } } }),
  )
  const source = restingHtml(
    `<doop-use component="${owner.id}" id="def456" overrides="${overrides}"></doop-use>`,
    components,
  )
  const reset = detachRequest(clearOwner)
  const changed = reset.prepare({ ...snapshot, source, components })
  if (changed.kind !== 'ready') throw new Error(JSON.stringify(changed))
  const saved = reset.receipt(changed, 21)
  const reverse = detachRequest({
    type: 'reverse-component-property',
    requestId: clearOwner.requestId + 'undo',
    targetRequestId: clearOwner.requestId,
    canvasId: snapshot.canvasId,
    frameId: snapshot.frameId,
  })
  const after = { ...snapshot, source: changed.source, components, version: 21 }
  expect(reverse.prepare(after, saved)).toMatchObject({ kind: 'ready', source })
  for (const target of [swapped, icon]) {
    const revised = components.map((def) => (def === target ? { ...def, rev: def.rev + 1 } : def))
    expect(reverse.prepare({ ...after, components: revised }, saved).kind).toBe('conflict')
  }
  expect(changed.required).toEqual(expect.arrayContaining(components))
})

it('reverses two fields of one nested part together, rejecting duplicate fields and an overlapping reset', () => {
  const { requestId: _id, frameId, canvasId, baseVersion, ...text } = fieldEdit
  const style = { ...text, field: color.field, expectedValue: color.expectedValue, next: color.next }
  const prefix = 'server:' + Date.now() + ':'
  const input = { ...batchOf([text, style]), requestId: prefix + 'fields', frameId, canvasId, baseVersion }
  const read = (data: unknown) => {
    const request = propertyRequest('server', canvasId, 'ada', data)
    if (request.kind !== 'request') throw new Error(request.kind)
    return request
  }
  const request = read(input)
  const prepared = request.prepare(notes)
  if (prepared.kind !== 'ready' || !('references' in prepared)) throw new Error(JSON.stringify(prepared))
  expect(prepared.references.size).toBe(1)
  expect(prepared.inverse).toMatchObject({ changes: [{ field: style.field }, { field: 'text' }] })
  const undo = read({
    type: 'reverse-component-property',
    requestId: prefix + 'undo',
    canvasId,
    frameId,
    targetRequestId: input.requestId,
  })
  const current = { ...notes, source: prepared.source, version: 21 }
  const receipt = request.receipt(prepared, 21)
  expect(undo.prepare(current, receipt)).toMatchObject({ kind: 'ready', source: notes.source })
  const reset = {
    type: 'reset-component-part',
    instanceId: text.instanceId,
    componentId: text.componentId,
    revision: text.revision,
    parent: text.parent,
    part: text.part,
    expectedPart: { text: 'Old' },
  }
  for (const changes of [
    [text, text],
    [style, style],
    [reset, text],
    [style, reset],
  ]) {
    expect(preparePropertyEdit(notes, { ...input, changes }).kind).toBe('invalid')
  }
})

const overrideCommand = (parts: object) => ({
  ...clearOwner,
  type: 'edit-component-overrides',
  changes: { definitions: definitionVersions(filled.components), parts },
})

it('guards rich slot replacements through retry, undo and redo', () => {
  const change = overrideCommand({
    right: { slot: '<em>Rich &amp; new</em>' },
  })
  const forward = detachRequest(change)
  const patch = forward.prepare(filled)
  if (patch.kind !== 'ready') throw new Error(JSON.stringify(patch))
  expect(patch.source.startsWith(prefix)).toBe(true)
  expect(patch.source).toContain(iconSlot('<span>Before</span><b>' + use + '</b>' + linkUse))
  expect(patch.source).toContain(extraSlot('<em>Rich &amp; new</em>'))
  const after = { ...filled, source: patch.source, version: 21 }
  expect(forward.prepare(after).kind).toBe('conflict')
  const reverse = detachRequest({
    type: 'reverse-component-property',
    requestId: change.requestId + 'undo',
    targetRequestId: change.requestId,
    canvasId: filled.canvasId,
    frameId: filled.frameId,
  })
  const saved = forward.receipt(patch, 21)
  const undo = reverse.prepare(after, saved)
  if (undo.kind !== 'ready') throw new Error(JSON.stringify(undo))
  expect(undo.source).toBe(filled.source)
  const redo = detachRequest({
    type: 'reverse-component-property',
    requestId: change.requestId + 'redo',
    targetRequestId: change.requestId + 'undo',
    canvasId: filled.canvasId,
    frameId: filled.frameId,
  })
  expect(redo.prepare({ ...filled, version: 22 }, reverse.receipt(undo, 22))).toMatchObject({
    kind: 'ready',
    source: patch.source,
  })
  const amend = (parts: object) => detachRequest({ ...overrideCommand(parts), baseVersion: 21 }).prepare(after)
  const second = amend({ right: { slot: '<b>Other</b>' } })
  if (second.kind !== 'ready') throw new Error(JSON.stringify(second))
  expect(second.source).toContain('<b>Other</b>')
  expect(reverse.prepare({ ...after, source: second.source }, saved).kind).toBe('conflict')
  expect(amend({ right: null })).toMatchObject({ kind: 'ready', source: filled.source })
})
it.each([
  ['a component placed in a slot', placed],
  ['the slots of an instance', overrideCommand({ right: { slot: '<em>New</em>' } })],
  ['every slot of an instance', clearOwner],
  ['an instance with slots, by detaching it', { ...detachCommand, componentId: panel.id, revision: panel.rev }],
])('edits %s, and undoes it exactly, where slot content was stored without keys', (_what, change) => {
  const source = withoutSlotKeys(filled.source)
  expect(source).not.toBe(filled.source)
  const forward = detachRequest({ ...change, requestId: clearOwner.requestId })
  const patch = forward.prepare({ ...filled, source: source as typeof filled.source })
  const keyed = forward.prepare(filled)
  if (patch.kind !== 'ready' || keyed.kind !== 'ready') throw new Error(JSON.stringify([patch, keyed]))
  expect(sameStored(patch.source, keyed.source)).toBe(true)
  const undo = detachRequest({
    type: 'reverse-component-property',
    requestId: clearOwner.requestId + 'undo',
    targetRequestId: clearOwner.requestId,
    canvasId: filled.canvasId,
    frameId: filled.frameId,
  })
  const after = { ...filled, source: patch.source, version: 21 }
  expect(undo.prepare(after, forward.receipt(patch, 21))).toMatchObject({ kind: 'ready', source })
})

it('edits text in a slot stored without its key, or renamed since it was stored', () => {
  const page = slotPage('Mine')
  const edit = { ...slotCommand, expectedText: 'Mine' }
  const old = { ...page, source: withoutSlotKeys(page.source) as typeof page.source }
  const patch = preparePropertyEdit(old, edit)
  if (patch.kind !== 'ready') throw new Error(JSON.stringify(patch))
  expect(patch.source).toBe(old.source.replace('<template slot="icon">Mine</template>', iconSlot('Changed')))

  const [def, link] = page.components
  const renamed = {
    ...def!,
    template: def!.template.replace('data-doop-slot="icon"', 'data-doop-slot="mark"'),
    slots: [{ name: 'mark', suggested: [] }, def!.slots[1]!],
  }
  const now = preparePropertyEdit({ ...page, components: [renamed, link!] }, { ...edit, slotName: 'mark' })
  if (now.kind !== 'ready') throw new Error(JSON.stringify(now))
  expect(now.source).toBe(page.source.replace(iconSlot('Mine'), slotFill('mark', 'left', 'Changed')))
})

it('edits a component in a slot that was renamed since it was stored', () => {
  const renamed = {
    ...panel,
    template: panel.template.replace('data-doop-slot="icon"', 'data-doop-slot="mark"'),
    slots: [{ name: 'mark', suggested: [] }, panel.slots[1]!],
  }
  const page = { ...filled, components: [renamed, button, link] }
  const patch = preparePropertyEdit(page, { ...placed, parent: { ...position, slotName: 'mark' } })
  if (patch.kind !== 'ready') throw new Error(JSON.stringify(patch))
  expect(patch.source).toBe(filled.source.replace('id="abc123"', 'id="abc123" label="Buy"'))
})

it('rejects stale definitions, raw reference writes, ID collisions, escaped slots and inline data', () => {
  const edit = (parts: object) => detachRequest(overrideCommand(parts))
  const drift = { ...filled, components: [panel, button, { ...link, rev: link.rev + 1 }] }
  expect(edit({ left: null }).prepare(drift).kind).toBe('conflict')
  for (const parts of [
    { root: { attrs: { 'data-doop-id': 'abc123' } } },
    { root: { style: { color: 'red' } } },
    { root: { hidden: true } },
    { right: { tag: 'article' } },
    { bad: { text: 'x' } },
    { left: { html: 'x' } },
    { left: { source: 'raw' } },
    { root: { style: { color: 'red; display:none' } } },
    { left: { slot: '', text: 'bad' } },
  ]) {
    expect(propertyRequest('server', filled.canvasId, 'ada', overrideCommand(parts)).kind).toBe('invalid')
  }
  for (const parts of [
    { root: null },
    { root: { slot: 'x' } },
    { right: { slot: use } },
    { right: { slot: '</template></doop-use><p>outside</p>' } },
    { right: { slot: '<img src="data:image/png;base64,QUJD">' } },
  ])
    expect(['conflict', 'unsupported']).toContain(edit(parts).prepare(filled).kind)
})
