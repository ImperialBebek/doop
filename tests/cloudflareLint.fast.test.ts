import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it } from 'vitest'
import { lint, scratchRepo } from './lintHarness.ts'

it('runs Cloudflare and type-aware rules while keeping Doop’s null checks and stricter test types', async () => {
  const scratch = await scratchRepo([
    ['tsconfig.json', JSON.stringify({ compilerOptions: { target: 'ES2022', types: [] } })],
    ['shared/values.ts', 'export const one = 1, two = 2\nexport type Value = number'],
    [
      'shared/imports.ts',
      'import { one } from "./values"\nimport { two } from "./values"\nexport const sum = one + two',
    ],
    ['shared/types.ts', 'import { type Value } from "./values"\nexport type Pair = [Value, Value]'],
    ['shared/count.ts', 'declare function count(): number\nexport async function read() { await count() }'],
    ['shared/name.ts', 'export const name = (text: string) => decodeURIComponent(JSON.parse(text))'],
    ['actors/cache.ts', 'const cache = JSON.parse("{}")\nexport const found = cache.has("id")'],
    ['server/label.ts', 'export const label = (item: { title: string }) => String(item)'],
    [
      'shared/counter.ts',
      'class Counter { n = 0; next() { return ++this.n } }\nexport const next = new Counter().next',
    ],
    ['server/body.ts', 'export const body = (text: string): string => JSON.parse(text)'],
    ['src/lib/saved.ts', 'export const saved = (text: string) => JSON.parse(text).name'],
    ['shared/write.ts', 'export function read() { let n = 0; n = 1; return n }'],
    ['shared/reducer.ts', 'export const copy = [1, 2].reduce((all, n) => all.concat(n), [] as number[])'],
    ['src/compare.ts', 'export const equal = (n: unknown) => n == 1'],
    ['src/missing.ts', 'export const missing = (n: unknown) => n == null'],
    ['src/rejection.ts', 'export const handled = Promise.resolve().catch((err: Error) => err.message)'],
    ['tests/redundant.test.ts', 'export const copy = (text: string) => text as string'],
    ['tests/unsafe.test.ts', 'export const identity = (value: any) => value'],
  ])
  try {
    const reports = lint(path.join(scratch, 'repo'))
    expect(reports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ filename: 'shared/imports.ts', code: 'import(no-duplicates)' }),
        expect.objectContaining({ filename: 'shared/types.ts', code: 'typescript(no-import-type-side-effects)' }),
        expect.objectContaining({ filename: 'shared/count.ts', code: 'typescript(await-thenable)' }),
        expect.objectContaining({ filename: 'shared/name.ts', code: 'typescript(no-unsafe-argument)' }),
        expect.objectContaining({ filename: 'actors/cache.ts', code: 'typescript(no-unsafe-assignment)' }),
        expect.objectContaining({ filename: 'actors/cache.ts', code: 'typescript(no-unsafe-member-access)' }),
        expect.objectContaining({ filename: 'actors/cache.ts', code: 'typescript(no-unsafe-call)' }),
        expect.objectContaining({ filename: 'server/label.ts', code: 'typescript(no-base-to-string)' }),
        expect.objectContaining({ filename: 'shared/counter.ts', code: 'typescript(unbound-method)' }),
        expect.objectContaining({ filename: 'server/body.ts', code: 'typescript(no-unsafe-return)' }),
        expect.objectContaining({ filename: 'src/lib/saved.ts', code: 'typescript(no-unsafe-member-access)' }),
        expect.objectContaining({ filename: 'shared/write.ts', code: 'eslint(no-useless-assignment)' }),
        expect.objectContaining({ filename: 'shared/reducer.ts', code: 'quality(no-reduce-accumulator-copy)' }),
        expect.objectContaining({ filename: 'src/compare.ts', code: 'eslint(eqeqeq)' }),
        expect.objectContaining({
          filename: 'src/rejection.ts',
          code: 'typescript(use-unknown-in-catch-callback-variable)',
        }),
        expect.objectContaining({
          filename: 'tests/redundant.test.ts',
          code: 'typescript(no-unnecessary-type-assertion)',
        }),
        expect.objectContaining({ filename: 'tests/unsafe.test.ts', code: 'typescript(no-explicit-any)' }),
      ]),
    )
    expect(reports.filter((report) => report.filename === 'src/missing.ts')).toEqual([])
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
})
