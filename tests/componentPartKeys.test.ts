import { describe, expect, it, vi } from 'vitest'

vi.mock('../server/db/persist.ts', async () => (await import('./support/persistStandIn.ts')).persistStandIn())

import * as actions from '../server/canvas/actions.ts'
import { compactFrameHtml } from '../server/canvas/components/componentActions.ts'
import { alignParts, attrOf, parseTemplateRoot, templateElements } from '../server/canvas/components/componentEngine.ts'
import { whenIdle } from '../server/canvas/frames/propagation.ts'
import { store } from '../server/canvas/store.ts'
import type { Actor } from '../shared/types.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'
import { createComponentFromHtml, updateComponent } from '../server/canvas/frames/frameComponents.ts'

/*
 * A part key is how an instance's overrides find their element. Agent reports (2026-11-11):
 * inserting a keyless element before a keyed one moved the keyed one's key, and the
 * overrides with it, onto the new element, with nothing in the impact report.
 */
const actor = { name: 'Tester', kind: 'agent', color: '#000', clientId: 'x' } as unknown as Actor

/** The key on the element whose `label` (a `<doop-use>`) or text is `label`. */
function keyOf(template: string, label: string): string | undefined {
  const tag = new RegExp(`<[^>]*\\blabel="${label}"[^>]*>|<[^>]*>${label}<`).exec(template)?.[0] ?? ''
  return new RegExp(`${DOOP_ATTR.part}="([a-z]+)"`).exec(tag)?.[1]
}

async function footer() {
  const canvas = store.createCanvas('parts', 'owner-parts')
  await createComponentFromHtml(
    canvas.id,
    { name: 'Button', html: '<button class="b"><span data-doop-prop="label">Go</span></button>' },
    actor,
  )
  const def = (
    await createComponentFromHtml(
      canvas.id,
      { name: 'Step Footer', html: '<div class="f"><doop-use component="Button" label="Skip"></doop-use></div>' },
      actor,
    )
  ).component
  return { canvas, def }
}

describe('a nested instance added to a main', () => {
  it('in front of a keyed one leaves that one its key', async () => {
    const { canvas, def } = await footer()
    const skip = keyOf(def.template, 'Skip')!
    const sent = def.template.replace('<doop-use', '<doop-use component="Button" label="Previous"></doop-use><doop-use')
    const after = (await updateComponent(canvas.id, 'Step Footer', { html: sent }, actor)).component
    expect(keyOf(after.template, 'Skip')).toBe(skip)
    expect(keyOf(after.template, 'Previous')).toBeDefined()
    expect(keyOf(after.template, 'Previous')).not.toBe(skip)
  })

  it('gets a key of its own, not the one every use of that component shares', async () => {
    const { canvas, def } = await footer()
    const sent = def.template.replace(
      '</div>',
      '<doop-use component="Button" label="Next"></doop-use><doop-use component="Button" label="Done"></doop-use></div>',
    )
    const after = (await updateComponent(canvas.id, 'Step Footer', { html: sent }, actor)).component
    const keys = ['Skip', 'Next', 'Done'].map((label) => keyOf(after.template, label))
    expect(new Set(keys).size).toBe(3)
    /* the main's frame carries the same keys as the template */
    const main = store.getFrame(after.mainFrameId!)!.html
    const nested = [...main.matchAll(new RegExp(`<button[^>]*${DOOP_ATTR.instance}[^>]*>`, 'g'))].map(
      ([tag]) => new RegExp(`${DOOP_ATTR.part}="([a-z]+)"`).exec(tag)?.[1],
    )
    expect(nested).toEqual(keys)
  })
})

describe('a keyless element added to a main', () => {
  it('in front of a keyed sibling of the same tag leaves the sibling its key', async () => {
    const canvas = store.createCanvas('list', 'owner-parts')
    const def = (
      await createComponentFromHtml(
        canvas.id,
        { name: 'List', html: '<ul><li>Second</li></ul>', autoProps: false },
        actor,
      )
    ).component
    const second = keyOf(def.template, 'Second')!
    const sent = def.template.replace(/<li /, '<li>First</li><li ')
    const after = (await updateComponent(canvas.id, 'List', { html: sent }, actor)).component
    expect(keyOf(after.template, 'Second')).toBe(second)
    expect(keyOf(after.template, 'First')).not.toBe(second)
  })

  it('still takes the old key by place when the agent resent the markup with no keys at all', async () => {
    const canvas = store.createCanvas('resend', 'owner-parts')
    const def = (
      await createComponentFromHtml(
        canvas.id,
        { name: 'Pair', html: '<div><h2>Title</h2><p>Body</p></div>', autoProps: false },
        actor,
      )
    ).component
    const sent = '<div><h2>New title</h2><p>New body</p></div>'
    const after = (await updateComponent(canvas.id, 'Pair', { html: sent }, actor)).component
    expect(keyOf(after.template, 'New title')).toBe(keyOf(def.template, 'Title'))
    expect(keyOf(after.template, 'New body')).toBe(keyOf(def.template, 'Body'))
  })
})

describe('a main read back in short form and saved', async () => {
  it('keeps the keys of the instances nested in it, so nothing about the component changes', async () => {
    const { canvas, def } = await footer()
    const main = store.getFrame(def.mainFrameId!)!
    const compact = compactFrameHtml(main)
    expect(compact).toContain(`${DOOP_ATTR.part}="${keyOf(def.template, 'Skip')}"`)
    actions.updateFrame(main.id, { html: compact }, actor)
    const after = store.getComponents(canvas.id).find((d) => d.id === def.id)!
    expect(after.template).toBe(def.template)
    expect(after.rev).toBe(def.rev)
  })

  it('keeps the element ids of the instances nested in it, so comments and links still find them', async () => {
    const { def } = await footer()
    const main = store.getFrame(def.mainFrameId!)!
    const ids = () =>
      [...store.getFrame(main.id)!.html.matchAll(new RegExp(`<button[^>]*${DOOP_ATTR.instance}[^>]*>`, 'g'))].map(
        ([tag]) => /data-doop-id="([^"]+)"/.exec(tag)?.[1],
      )
    const before = ids()
    expect(before[0]).toBeDefined()
    actions.updateFrame(main.id, { html: compactFrameHtml(main) }, actor)
    expect(ids()).toEqual(before)
  })
})

describe('slot identity across a main rewrite', () => {
  const actionsSlot = '<div data-doop-slot="actions" data-doop-part="a"></div>'
  const unkeyed = '<div data-doop-slot="actions"></div>'

  function alignedKeys(before: string, after: string) {
    const root = parseTemplateRoot(`<section>${after}</section>`)!
    alignParts(root, parseTemplateRoot(`<section>${before}</section>`))
    return templateElements(root)
      .slice(1)
      .map((el) => attrOf(el, DOOP_ATTR.part))
  }

  it('keeps the instance fill when a new sibling occupies the old position and the slot moves into a footer', async () => {
    const canvas = store.createCanvas('Slot move', 'owner')
    const fill = '<template slot="actions"><button>Save</button></template>'
    await createComponentFromHtml(canvas.id, { name: 'FlowStep', html: `<section>${unkeyed}</section>` }, actor)
    const frame = actions.createFrame(
      canvas.id,
      { name: 'Instance', html: `<doop-use component="FlowStep" id="abc123">${fill}</doop-use>` },
      actor,
    )!
    expect(compactFrameHtml(frame)).toContain(fill)
    const html = `<section><div>New</div><footer>${unkeyed}</footer></section>`
    await updateComponent(canvas.id, 'FlowStep', { html }, actor)
    await whenIdle()
    expect(compactFrameHtml(store.getFrame(frame.id)!)).toContain(fill)
  })

  it('follows reordered names and leaves the ordinary sibling its key', () => {
    const before =
      actionsSlot + '<div data-doop-part="b">Note</div><div data-doop-part="c" data-doop-slot="info"></div>'
    const after = `<div data-doop-slot="info"></div>${unkeyed}<div>Note</div>`
    expect(alignedKeys(before, after)).toEqual(['c', 'a', 'b'])
  })

  it('matches across host tag changes but respects a key written on the slot or claimed elsewhere', () => {
    expect(alignedKeys(actionsSlot, '<footer data-doop-slot="actions"></footer>')).toEqual(['a'])
    expect(alignedKeys(actionsSlot, '<footer data-doop-slot="actions" data-doop-part="b"></footer>')).toEqual(['b'])
    expect(alignedKeys(actionsSlot, `${unkeyed}<p data-doop-part="a"></p>`)).toEqual([undefined, 'a'])
  })

  it('does not guess across parents for ambiguous, empty or changed names', () => {
    const duplicate = '<div data-doop-slot="actions" data-doop-part="b"></div>'
    const empty = '<div data-doop-slot=""></div>'
    const renamed = '<div data-doop-slot="other"></div>'
    expect(alignedKeys(actionsSlot + duplicate, `<footer>${unkeyed}</footer>`)).toEqual([undefined, undefined])
    expect(alignedKeys(actionsSlot, `<footer>${unkeyed}${unkeyed}</footer>`)).toEqual([undefined, undefined, undefined])
    expect(alignedKeys(actionsSlot.replace('actions', ''), `<footer>${empty}</footer>`)).toEqual([undefined, undefined])
    expect(alignedKeys(actionsSlot, `<footer>${renamed}</footer>`)).toEqual([undefined, undefined])
    expect(alignedKeys(actionsSlot, renamed)).toEqual(['a'])
  })

  it('ignores slot names and part keys inside nested instances', () => {
    const child = `<article data-doop-instance="child">${actionsSlot}</article>`
    expect(alignedKeys(child, `<footer>${unkeyed}</footer>`)).toEqual([undefined, undefined])
    expect(alignedKeys(actionsSlot, `${child}<footer>${unkeyed}</footer>`)).toEqual([undefined, undefined, 'a'])
  })
})
