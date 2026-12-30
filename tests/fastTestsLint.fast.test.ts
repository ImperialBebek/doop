import { rm } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Diagnostic, lint, scratchRepo } from './lintHarness.ts'

/**
 * The fast-test-file rule (scripts/lint-fast-tests.mjs), run the way `bun run lint` runs it: this repo's
 * oxlint.config.ts and oxlint, over probe files laid out like the repo in a scratch directory (tests/lintHarness.ts
 * says why). A *.fast.test.ts file runs without isolation (unit-fast in vite.config.ts), so it may not use what
 * needs a fresh module graph or leaves the shared worker changed.
 */

/* vitest picks a file's environment from `@vitest-environment <name>` anywhere in its text, this file's probe strings
   included, so the marker is put together here (written out, this file would run in happy-dom) */
const ENV = '@vitest-' + 'environment'

/** probe file -> its source -> how many reports the rule makes in it */
const PROBES: [string, string, number][] = [
  ['tests/mock.fast.test.ts', "import { vi } from 'vitest'\nvi.mock('../server/canvas/store.ts')", 1],
  [
    'tests/everyApi.fast.test.ts',
    [
      "import { vi } from 'vitest'",
      "vi.doMock('../server/canvas/store.ts')",
      'const h = vi.hoisted(() => 1)',
      'vi.resetModules()',
      "vi.stubGlobal('fetch', h)",
      "vi.stubEnv('CI', '1')",
      'vi.useFakeTimers()',
    ].join('\n'),
    6,
  ],
  /* `vitest` is the same object as `vi`, and a computed name is the same call */
  ['tests/vitestName.fast.test.ts', "import { vitest } from 'vitest'\nvitest.mock('../server/canvas/store.ts')", 1],
  ['tests/computed.fast.test.ts', "import { vi } from 'vitest'\nvi['useFakeTimers']()", 1],
  /* a DOM environment, wherever vitest would find it: a comment, a docblock, even a string; once per file */
  ['tests/lineEnv.fast.test.ts', `// ${ENV} happy-dom\nexport {}`, 1],
  ['tests/docblockEnv.fast.test.tsx', `/**\n * ${ENV} jsdom\n */\nexport {}`, 1],
  ['tests/stringEnv.fast.test.ts', `export const probe = '${ENV} node'\nexport const again = '${ENV} jsdom'`, 1],
  ['tests/jestEnv.fast.test.ts', '// @jest-' + 'environment jsdom\nexport {}', 1],
  /* any folder under tests/, .tsx too */
  ['tests/sub/nested.fast.test.ts', "import { vi } from 'vitest'\nvi.mock('../../server/canvas/store.ts')", 1],
  ['tests/view.fast.test.tsx', "import { vi } from 'vitest'\nvi.mock('../src/lib/theme.ts')", 1],
  /* what a fast file may do: spies and fakes it makes itself, and the names in a string */
  [
    'tests/ok.fast.test.ts',
    `import { vi } from 'vitest'\nconst f = vi.fn()\nvi.spyOn({ f }, 'f')\nexport const text = 'vi.mock(x) ${ENV}'`,
    0,
  ],
  /* every other test file is isolated, and may */
  ['tests/isolated.test.ts', `// ${ENV} happy-dom\nimport { vi } from 'vitest'\nvi.mock('../x.ts')`, 0],
  ['tests/chromium.chrome.test.ts', "import { vi } from 'vitest'\nvi.mock('../x.ts')", 0],
  ['tests/route.server.test.ts', "import { vi } from 'vitest'\nvi.useFakeTimers()", 0],
]

const RULE = 'fast-tests(no-isolated-apis)'

let scratch = ''
let diagnostics: Diagnostic[] = []

beforeAll(async () => {
  scratch = await scratchRepo(PROBES)
  diagnostics = lint(path.join(scratch, 'repo')).filter((d) => d.code === RULE)
}, 60_000)

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

describe('fast-test-file lint rule', () => {
  it.each(PROBES)('%s: %s', (file, _source, reports) => {
    expect(diagnostics.filter((d) => d.filename === file)).toHaveLength(reports)
  })

  it('says why, and how to keep the call', () => {
    expect(diagnostics.find((d) => d.filename === 'tests/mock.fast.test.ts')?.message).toBe(
      "A *.fast.test.ts file shares its worker's modules and globals with the files run after it, so it cannot call `vi.mock`. Use it in an isolated test file: drop `.fast` from the file name.",
    )
    expect(diagnostics.find((d) => d.filename === 'tests/lineEnv.fast.test.ts')?.message).toBe(
      'A *.fast.test.ts file runs without isolation, in Node only, so it cannot ask for the happy-dom environment. Use it in an isolated test file: drop `.fast` from the file name.',
    )
    expect(diagnostics.find((d) => d.filename === 'tests/docblockEnv.fast.test.tsx')?.line).toBe(2)
  })
})
