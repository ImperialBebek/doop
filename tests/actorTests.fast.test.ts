import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { ACTOR_SETTING, actorTestFiles } from '../scripts/actor-tests.ts'

/* Which files `bun run test:actors`, and so CI's actor job, runs (scripts/actor-tests.ts). The
   gates below are put together from ACTOR_SETTING, so this file is not one of them. */

const read = `process.env.${ACTOR_SETTING}CONTROL_PLANE_URL`

/** What `actorTestFiles` answers for a repository holding `files`, each a path and its source. */
function found(files: Record<string, string>): string[] {
  const root = mkdtempSync(path.join(tmpdir(), 'doop-test-actor-files-'))
  try {
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
      writeFileSync(path.join(root, file), source)
    }
    return actorTestFiles(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it('finds every test file with a gate on the runtime, whatever its kind and however it is written', () => {
  expect(
    found({
      'tests/whole.test.ts': `const ACTORS = !!${read}\ndescribe.skipIf(!ACTORS)('', () => {})`,
      'tests/one.server.test.ts': `it.skipIf(!${read})('', () => {})`,
      'tests/both.browser.test.tsx': `const actor = !!${read}`,
      'tests/unpacked.test.ts': `const { ${ACTOR_SETTING}API_KEY: key } = process.env`,
      'tests/deep/nested.fast.test.ts': `it.runIf(${read})('', () => {})`,
      'addons/tests/addon.test.ts': `it.skipIf(!${read})('', () => {})`,
      'tests/ordinary.test.ts': `it('', () => {})`,
      'tests/support/helper.ts': `export const helper = 1`,
    }),
  ).toEqual([
    'addons/tests/addon.test.ts',
    'tests/both.browser.test.tsx',
    'tests/deep/nested.fast.test.ts',
    'tests/one.server.test.ts',
    'tests/unpacked.test.ts',
    'tests/whole.test.ts',
  ])
})

it('refuses a gate in a helper, which would leave the files that import it out', () => {
  expect(() =>
    found({
      'tests/support/runtime.ts': `export const ACTORS = !!${read}`,
      'tests/hidden.test.ts': `import { ACTORS } from './support/runtime.ts'\ndescribe.skipIf(!ACTORS)('', () => {})`,
    }),
  ).toThrow('tests/support/runtime.ts names a')
})

it('holds in this repository', () => {
  expect(actorTestFiles(process.cwd())).toContain('tests/canvasActors.server.test.ts')
})
