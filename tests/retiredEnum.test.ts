import { expect, it } from 'vitest'
import { compactDocument, contextOfDefs } from '../shared/componentEngine.ts'
import { prepareChunk, prepareFrameHtml } from '../shared/framePipeline.ts'
import { define, defs, prepared, store } from './editedFrames.ts'

define('cbadge0001', 'Badge', '<span data-doop-prop="label">New</span>')
const badge = defs.find((def) => def.name === 'Badge')!
const tone = { name: 'tone', type: 'enum' as const, options: ['solid', 'ghost'], default: 'solid' }
store.saveComponent({ ...badge, props: [...badge.props, tone] })
const use = '<doop-use component="Badge" id="abcdef" label="First" tone="ghost"></doop-use>'
const original = prepared(use)
const inSlot = prepared(`<doop-use component="Card" id="abc123">${use}</doop-use>`)
const props = [...badge.props, { ...tone, options: ['solid', 'light'] }]
store.saveComponent({ ...badge, props })
store.saveComponent({ ...badge, id: 'cother0001', name: 'Other', props })

const compact = (html: string) =>
  compactDocument(
    html,
    contextOfDefs(() => defs),
  )
function write(html: string, prior = original) {
  const result = prepareFrameHtml(store, 'frame', html, 'Ada', prior)
  return { html: compact(result.html), issues: result.issues.map((issue) => issue.code) }
}

it('keeps the existing assignment when an invalid edit is ignored, until explicitly changed or reset', () => {
  expect(write(use.replace('ghost', 'typo'))).toEqual({ html: use, issues: ['invalid_prop_value'] })
  expect(write(original.replace('data-tone="ghost"', 'data-tone="typo"'))).toEqual({
    html: use,
    issues: ['invalid_prop_value'],
  })
  const changed = use.replace('ghost', 'light')
  expect(write(changed)).toEqual({ html: changed, issues: [] })
  const reset = use.replace(' tone="ghost"', '')
  expect(write(reset)).toEqual({ html: reset, issues: [] })
  expect(write(use, prepared(reset))).toEqual({ html: reset, issues: ['invalid_prop_value'] })
})

it('only accepts a retired option on the same instance of the same component', () => {
  for (const html of [
    use.replace('abcdef', 'ab1234'),
    use.replace('Badge', 'Other'),
    use.replace(' id="abcdef"', ''),
  ]) {
    const result = write(html)
    expect(result.issues).toEqual(['invalid_prop_value'])
    expect(result.html).not.toContain('ghost')
  }
  const duplicated = write(use + use)
  expect(duplicated.issues).toEqual(['invalid_prop_value'])
  expect(duplicated.html.match(/tone="ghost"/g)).toHaveLength(1)
})

it('retains the assignment in a slot and through a streamed rewrite', () => {
  const edited = compact(inSlot).replace('First', 'Next')
  expect(write(edited, inSlot)).toEqual({ html: edited, issues: [] })
  const chunk = prepareChunk(store, use, '', 'Ada', original)
  expect(chunk.issues).toEqual([])
  expect(compact(chunk.html)).toBe(use)
})
