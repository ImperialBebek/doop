import { expect, it } from 'vitest'
import { z } from 'zod'
import { finite } from '../shared/schemaFields.ts'
import { plainWording } from '../server/http/zodWording.ts'

/* The words a REST 400 and a refused Doop Agent call have always named a wrong value with
   (server/http/zodWording.ts): each row is a schema, a value it refuses and what was said. */

const said = (schema: z.ZodType, value: unknown) =>
  schema.safeParse(value, { error: plainWording }).error?.issues.map((issue) => issue.message)

it.each<[string, z.ZodType, unknown, string]>([
  ['a missing value', z.string(), undefined, 'Required'],
  ['a wrong type', z.string(), 5, 'Expected string, received number'],
  ['null', z.number(), null, 'Expected number, received null'],
  ['a list', z.boolean(), [], 'Expected boolean, received array'],
  ['an object', z.array(z.string()), {}, 'Expected array, received object'],
  ['a fraction', z.number().int(), 1.5, 'Expected integer, received float'],
  ['a record', z.record(z.string(), z.string()), 'x', 'Expected object, received string'],
  ['text too long', z.string().max(3), 'four', 'String must contain at most 3 character(s)'],
  ['text too short', z.string().min(1), '', 'String must contain at least 1 character(s)'],
  ['a number too small', z.number().min(0.1), 0, 'Number must be greater than or equal to 0.1'],
  ['a number too big', z.number().max(12), 13, 'Number must be less than or equal to 12'],
  ['a list too short', z.array(z.string()).min(1), [], 'Array must contain at least 1 element(s)'],
  ['a list too long', z.array(z.string()).max(1), ['a', 'b'], 'Array must contain at most 1 element(s)'],
  ['an unknown option', z.enum(['png', 'jpg']), 'gif', "Invalid enum value. Expected 'png' | 'jpg', received 'gif'"],
  ['an option of the wrong type', z.enum(['png', 'jpg']), 5, "Expected 'png' | 'jpg', received number"],
  ['a missing option', z.enum(['png', 'jpg']), undefined, 'Required'],
  ['another literal', z.literal('join'), 'leave', 'Invalid literal value, expected "join"'],
  ['no member of a union', z.union([z.string(), z.number()]), true, 'Invalid input'],
  ['a URL that is none', z.url(), 'not a url', 'Invalid url'],
  ['an id that is none', z.uuid(), 'nope', 'Invalid uuid'],
])('says %s as it always has', (_what, schema, value, message) => {
  expect(said(schema, value)).toEqual([message])
})

it("leaves a schema's own message alone", () => {
  expect(said(finite, 'abc')).toEqual(['must be a finite number'])
  expect(said(finite, Infinity)).toEqual(['must be a finite number'])
  const named = z.string().refine((value) => value.startsWith('--'), 'not a token name')
  expect(said(named, 'color')).toEqual(['not a token name'])
})
