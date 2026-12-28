import { expect, it } from 'vitest'
import { z } from 'zod'
import { apiRoutes } from '../shared/api/index.ts'
import {
  anyNumber,
  anyText,
  checkedByWrite,
  filled,
  flag,
  orIgnored,
  readBy,
  readByWrite,
  trimmed,
  worded,
} from '../shared/api/fields.ts'

/* Shipped apps keep sending what they always sent, so each of these fields reads it as its route did
   before it had a schema (shared/api/fields.ts). */

const reads = (field: z.ZodType, sent: unknown[]) => sent.map((value) => z.object({ field }).parse({ field: value }))
const refusal = (field: z.ZodType, body: object) => z.object({ field }).safeParse(body).error?.issues[0]?.message

it('reads a value of another type as the one it stands for', () => {
  expect(reads(flag, [true, 1, 'no', false, 0, '', null, undefined]).map(({ field }) => field)).toEqual([
    ...[true, true, true],
    ...[false, false, false, false, false],
  ])
  expect(reads(anyText, ['a', 5, true, null, undefined]).map(({ field }) => field)).toEqual(['a', '5', 'true', '', ''])
  expect(reads(trimmed, [' a ', 5, null]).map(({ field }) => field)).toEqual(['a', '5', ''])
  expect(reads(anyNumber, [5, '12', null]).map(({ field }) => field)).toEqual([5, 12, 0])
  expect(refusal(filled('name required'), { field: '  ' })).toBe('name required')
  expect(refusal(filled('name required'), {})).toBe('name required')
})

it('counts a value it cannot read as not sent, or passes it on to the write that answers for it', () => {
  expect(reads(orIgnored(z.string()), ['a', 5, null]).map(({ field }) => field)).toEqual(['a', undefined, undefined])
  expect(reads(checkedByWrite(z.array(z.string())), [['a'], [5], 'a']).map(({ field }) => field)).toEqual([
    ['a'],
    [5],
    'a',
  ])
  expect(z.object({ field: readByWrite<string>() }).parse({})).toEqual({})
})

it('says one thing for all that is wrong in a value', () => {
  const ids = worded('Expected up to 2 ids', z.array(z.string()).max(2))
  expect(['a', ['a', 'b', 'c'], [5], undefined].map((field) => refusal(ids, { field }))).toEqual(
    Array(4).fill('Expected up to 2 ids'),
  )
  const even = readBy((sent) => (Number(sent) % 2 ? 'an even number, please' : Number(sent)), z.number())
  expect(z.object({ field: even }).parse({ field: '4' })).toEqual({ field: 4 })
  expect(refusal(even, { field: 3 })).toBe('an even number, please')
})

it('leaves a guide where it is unless its place is given in numbers', () => {
  const { body } = apiRoutes['PUT /api/canvases/:id/guidelines/:name']
  expect(body.parse({ markdown: '# Brand', x: 10, y: 20 })).toEqual({ markdown: '# Brand', x: 10, y: 20 })
  for (const place of [null, '10', true, [], Number.NaN]) {
    const { x, y } = body.parse({ markdown: '# Brand', x: place, y: place })
    expect([x, y]).toEqual([undefined, undefined])
  }
})
