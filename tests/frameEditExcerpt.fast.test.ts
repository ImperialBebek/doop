import { expect, it } from 'vitest'
import { frameEditExcerpt } from '../shared/frameEditExcerpt.ts'

const first = '<doop-use component="Badge" id="abc123" label="Next >" tone="blue"></doop-use>'
const second = '<doop-use component="Badge" id="def456" label="Back" tone="red"></doop-use>'
const page = first + second

it('quotes a whole tag even with an angle bracket in a prop and prefers an exact ID', () => {
  expect(frameEditExcerpt(page, 'label="Next >"></doop-use>')).toBe(first)
  expect(frameEditExcerpt(page, 'id="def456" label="Old"')).toBe(second)
  expect(frameEditExcerpt(page, 'id="gone00" label="Back"')).toBeUndefined()
})

it('leaves out the excerpt for conflicting, repeated or absent fragments', () => {
  expect(frameEditExcerpt(page, 'label="Back" tone="blue"')).toBeUndefined()
  expect(frameEditExcerpt(page, '<doop-use component="Badge"></doop-use>')).toBeUndefined()
  expect(frameEditExcerpt(page, 'title="Back"')).toBeUndefined()
  expect(frameEditExcerpt('<a aria-label="Back">', 'label="Back"></doop-use>')).toBeUndefined()
})

it('bounds literal excerpts for long instances and ordinary markup', () => {
  const long = first.replace('tone="blue"', `title="${'a'.repeat(5000)}"`)
  const html = `${long}<h1>Launch today</h1>${long}`
  const excerpt = frameEditExcerpt(html, '<p>Launch today</p>')!
  expect(excerpt).toContain('<h1>Launch today</h1>')
  expect(excerpt.length).toBeLessThanOrEqual(480)
  expect(html).toContain(excerpt)
  const tag = frameEditExcerpt(long, 'label="Next >"></doop-use>')!
  expect(tag.length).toBeLessThanOrEqual(480)
  expect(tag).toContain('label="Next >"')
})
