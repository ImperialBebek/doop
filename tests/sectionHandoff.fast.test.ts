import { expect, it } from 'vitest'
import { handoffDesigns, pageSectionHandoffs, sectionHandoff } from '../shared/sectionHandoff'
import type { CanvasPageInfo, Frame } from '../shared/types'

const designs = handoffDesigns({ tokens: [], themes: [], components: [] })
const flow = { id: 'flow', name: 'Shop', x: 0, y: 0, width: 800, height: 600 }
const cart = { ...flow, id: 'cart', name: 'Cart', x: 25, y: 60, width: 310, height: 460 }
const pay = { ...cart, id: 'pay', name: 'Payment', x: 420 }
const sections = [flow, cart, pay]
const frame: Frame = {
  id: 'screen',
  name: 'Cart',
  canvasId: 'c',
  x: 60,
  y: 100,
  width: 200,
  height: 300,
  html: '<p>Original</p>',
  createdAt: 1,
  updatedAt: 1,
  updatedBy: 'Sam',
}
const page: CanvasPageInfo = { id: 'app', name: 'App', sections }
const frames = [frame, { ...frame, id: 'receipt', x: 480, hidden: true, locked: true }]
const signed: CanvasPageInfo = {
  ...page,
  sectionHandoffs: sections.map((s) => ({
    sectionId: s.id,
    approvedBy: 'Sam',
    approvedByUserId: 's',
    approvedAt: 42,
    status: 'completed',
    snapshot: sectionHandoff(page, s, frames, designs).snapshot,
  })),
}
function changed(current: Frame[]) {
  return [...pageSectionHandoffs(signed, current, designs)].filter(([, summary]) => summary.changed).map(([id]) => id)
}

it('flags the affected flows for nested membership changes, even when the parent still has the same screens', () => {
  const receipt = frames[1]!
  expect(changed([{ ...frame, x: 500 }, receipt])).toEqual(['flow', 'cart', 'pay'])
  expect(changed([frame, { ...receipt, width: 210 }])).toEqual(['flow', 'pay'])
  expect(changed([receipt])).toEqual(['flow', 'cart'])
  expect(changed([...frames, { ...frame, id: 'outside', x: 900 }])).toEqual([])
})

it('keeps sign-off through annotations, local movement, stack changes and page renames', () => {
  const amended = { ...frame, html: '<p data-doop-id="cde123">Original</p>', x: 80, updatedAt: 44 }
  expect(changed([frames[1]!, amended])).toEqual([])
  const renamed = { ...signed, name: 'Renamed', sections: [cart, pay, flow] }
  expect(sectionHandoff(renamed, flow, frames, designs).changed).toBe(false)
  expect(changed([{ ...amended, html: '<p data-doop-id="cde123">Edited</p>' }, frames[1]!])).toEqual(['flow', 'cart'])
})

it('rechecks the same frame when the component stylesheet changes', () => {
  const button = { id: 'cta', name: 'Buy', template: '<button>Buy</button>', head: [] }
  const screen = { ...frame, html: '<button data-doop-instance="cta" data-doop-rev="1">Buy</button>' }
  const version = (css: string) => {
    const design = handoffDesigns({ tokens: [], themes: [], components: [{ ...button, css }] })
    return sectionHandoff(page, flow, [screen], design).version
  }
  expect(version('button{color:red}')).not.toEqual(version('button{color:blue}'))
})
