import { rm } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Diagnostic, lint, reportsIn, scratchRepo } from './lintHarness.ts'
import { ISOLATED_PROBES, NO_UNDEF_PROBES, PROCESS_ENV_PROBES } from './lintProbes.ts'

const NO_UNDEF = ['eslint(no-undef)']
const PROCESS_ENV = ['eslint-js(no-restricted-syntax)']
const ISOLATED = ['doop(isolated-functions)']
const ALL = [...NO_UNDEF, ...PROCESS_ENV, ...ISOLATED]

const PROBES = [...NO_UNDEF_PROBES, ...PROCESS_ENV_PROBES, ...ISOLATED_PROBES]

/* a disable comment that names a rule as ESLint knew it switches nothing off, and is itself reported */
const OLD_NAMES: [file: string, source: string][] = [
  ['server/oldEnvName.ts', '// eslint-disable-next-line no-restricted-syntax\nexport const a = process.env.PORT\n'],
  [
    'server/oldIsolatedName.ts',
    'declare const page: { evaluate(fn: () => number): Promise<number> }\nconst LIMIT = 3\n// eslint-disable-next-line unicorn/isolated-functions\nexport const a = page.evaluate(() => LIMIT)\n',
  ],
  ['tools/unused.mjs', '// eslint-disable-next-line no-undef\nexport const a = 1\n'],
]

let scratch = ''
let diagnostics: Diagnostic[] = []

beforeAll(async () => {
  scratch = await scratchRepo([...PROBES, ...OLD_NAMES])
  diagnostics = lint(`${scratch}/repo`)
}, 60_000)

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

describe('undefined names in plain JavaScript', () => {
  it.each(NO_UNDEF_PROBES)('%s', (file, _source, reports) => {
    expect(reportsIn(diagnostics, file, ALL)).toEqual([...reports].sort())
  })
})

describe('process.env in the server', () => {
  it.each(PROCESS_ENV_PROBES)('%s', (file, _source, reports) => {
    expect(reportsIn(diagnostics, file, ALL)).toEqual([...reports].sort())
  })
})

describe('isolated functions', () => {
  it.each(ISOLATED_PROBES)('%s', (file, _source, reports) => {
    expect(reportsIn(diagnostics, file, ALL)).toEqual([...reports].sort())
  })
})

describe('disable comments', () => {
  const unused = (file: string) =>
    diagnostics.filter((d) => d.filename === file && d.code === undefined).map((d) => `${d.line}: ${d.message}`)

  it('one naming a rule as ESLint knew it switches nothing off', () => {
    expect(reportsIn(diagnostics, 'server/oldEnvName.ts', PROCESS_ENV)).toHaveLength(1)
    expect(reportsIn(diagnostics, 'server/oldIsolatedName.ts', ISOLATED)).toHaveLength(1)
  })

  it('one that switches nothing off is reported', () => {
    const message = '1: Unused eslint-disable directive (no problems were reported).'
    expect(unused('server/oldEnvName.ts')).toEqual([message])
    expect(unused('server/oldIsolatedName.ts')).toEqual([message.replace('1:', '3:')])
    expect(unused('tools/unused.mjs')).toEqual([message])
  })

  it('none of the probes carries one', () => {
    const files = new Set(PROBES.map(([file]) => file))
    expect(diagnostics.filter((d) => files.has(d.filename) && d.code === undefined)).toEqual([])
  })
})
