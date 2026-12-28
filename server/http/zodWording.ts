import { z } from 'zod'

/* What is wrong with a value, in the words Doop has always answered with: the 400 a REST body gets
   (server/http/validated.ts: `html: Expected string, received number`) and the refusal a Doop Agent
   call gets (`checkedInput` in server/agents/resident.ts). They were zod 3's; zod 4 words every issue
   differently (`Invalid input: expected string, received number`), and clients and agents have
   only ever read these. Passed to one parse (`schema.safeParse(value, { error: plainWording })`),
   never set for the process (`z.config`): the MCP SDK and better-auth may share this copy of zod
   and keep its own wording. A message a schema gives itself (`finite`, a `refine`) still wins. */

type Issue = Parameters<z.core.$ZodErrorMap>[0]

/** `'a' | 'b'`, as an expected value is listed. */
const listed = (values: readonly unknown[]) =>
  values.map((value) => (typeof value === 'string' ? `'${value}'` : String(value))).join(' | ')

/** What a value is, by the names the messages have always used. */
function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isNaN(value) ? 'nan' : 'number'
  if (value instanceof Date) return 'date'
  if (value instanceof Map) return 'map'
  if (value instanceof Set) return 'set'
  return typeof value
}

/** zod 4's name for a type it expected, as the messages name it. */
const EXPECTED: Partial<Record<string, string>> = { int: 'integer', record: 'object' }

function wrongType(issue: Extract<Issue, { code: 'invalid_type' }>): string {
  if (issue.input === undefined) return 'Required'
  if (issue.expected === 'int')
    return `Expected integer, received ${typeOf(issue.input) === 'number' ? 'float' : typeOf(issue.input)}`
  return `Expected ${EXPECTED[issue.expected] ?? issue.expected}, received ${typeOf(issue.input)}`
}

/** A value that is none of an enum's, or not a literal's. */
function wrongValue(issue: Extract<Issue, { code: 'invalid_value' }>): string {
  const [only] = issue.values
  if (issue.inst instanceof z.ZodLiteral && issue.values.length === 1)
    return `Invalid literal value, expected ${JSON.stringify(only)}`
  if (issue.input === undefined) return 'Required'
  if (typeof issue.input !== 'string') return `Expected ${listed(issue.values)}, received ${typeOf(issue.input)}`
  return `Invalid enum value. Expected ${listed(issue.values)}, received '${issue.input}'`
}

/** A size past its bound: `String must contain at most 200 character(s)`. */
function wrongSize(issue: Extract<Issue, { code: 'too_small' | 'too_big' }>): string {
  const small = issue.code === 'too_small'
  const bound = String(small ? issue.minimum : issue.maximum)
  const { inclusive, exact } = issue
  if (issue.origin === 'string') {
    const how = exact ? 'exactly' : inclusive ? (small ? 'at least' : 'at most') : small ? 'over' : 'under'
    return `String must contain ${how} ${bound} character(s)`
  }
  if (issue.origin === 'array') {
    const how = exact ? 'exactly' : inclusive ? (small ? 'at least' : 'at most') : small ? 'more than' : 'less than'
    return `Array must contain ${how} ${bound} element(s)`
  }
  if (issue.origin === 'number' || issue.origin === 'int') {
    if (small) return `Number must be ${inclusive ? 'greater than or equal to ' : 'greater than '}${bound}`
    return `Number must be ${inclusive ? 'less than or equal to' : 'less than'} ${bound}`
  }
  return 'Invalid input'
}

/** zod 3's wording for a zod 4 issue; undefined leaves an issue it has no words for to zod. */
export const plainWording: z.core.$ZodErrorMap = (issue) => {
  switch (issue.code) {
    case 'invalid_type':
      return wrongType(issue)
    case 'invalid_value':
      return wrongValue(issue)
    case 'too_small':
    case 'too_big':
      return wrongSize(issue)
    case 'invalid_format':
      return issue.format === 'regex' ? 'Invalid' : `Invalid ${issue.format}`
    case 'not_multiple_of':
      return `Number must be a multiple of ${String(issue.divisor)}`
    case 'unrecognized_keys':
      return `Unrecognized key(s) in object: ${listed(issue.keys)}`
    case 'invalid_union':
    case 'custom':
      return 'Invalid input'
    default:
      return undefined
  }
}
