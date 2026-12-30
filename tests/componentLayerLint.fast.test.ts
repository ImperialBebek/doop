import { rm } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Diagnostic, lint, reportsIn, scratchRepo } from './lintHarness.ts'
import { COMPONENT_LAYER_PROBES, type LintProbe } from './lintProbes.ts'

/**
 * The component-layer rule (`eslint-js/no-restricted-syntax` over the screens, in oxlint.config.ts), run the way
 * `bun run lint` runs it: every banned pattern is reported once, with its own message, and the named scale, tokens
 * and Pressable-free markup it steers people to pass. The cases are in tests/lintProbes.ts, each a screen of its
 * own; most sit under src/pages, which nothing exempts.
 */

const RULE = ['eslint-js(no-restricted-syntax)']

/* a disable comment in either spelling lets a line through; one naming the rule as ESLint knew it does not, and is
   reported as doing nothing */
const DIRECTIVES: LintProbe = [
  'src/pages/Directives.tsx',
  `export const Probe = () => (
  <div>
    {/* oxlint-disable-next-line eslint-js/no-restricted-syntax */}
    <button />
    {/* eslint-disable-next-line eslint-js/no-restricted-syntax */}
    <input />
    {/* eslint-disable-next-line no-restricted-syntax */}
    <select />
    <textarea /> {/* oxlint-disable-line eslint-js/no-restricted-syntax */}
  </div>
)
`,
  [
    '8: Compose the primitives in src/components/ui (Button, IconButton, Pressable, Input, SearchField, Textarea, Select…) instead of a raw element.',
  ],
]

let scratch = ''
let diagnostics: Diagnostic[] = []

beforeAll(async () => {
  scratch = await scratchRepo([...COMPONENT_LAYER_PROBES, DIRECTIVES])
  diagnostics = lint(`${scratch}/repo`)
}, 60_000)

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

describe('component-layer lint rule', () => {
  it.each(COMPONENT_LAYER_PROBES)('%s', (file, _source, reports) => {
    expect(reportsIn(diagnostics, file, RULE)).toEqual([...reports].sort())
  })

  it('reports each banned pattern and passes what it steers people to', () => {
    const reporting = COMPONENT_LAYER_PROBES.filter(([, , reports]) => reports.length > 0)
    expect(reporting.length).toBeGreaterThan(40)
    expect(COMPONENT_LAYER_PROBES.length - reporting.length).toBeGreaterThan(15)
  })

  it('is switched off for a line by a comment naming it, in either spelling', () => {
    const [file, , reports] = DIRECTIVES
    expect(reportsIn(diagnostics, file, RULE)).toEqual(reports)
  })

  it('reports a disable comment that names no rule reporting there', () => {
    const unused = diagnostics.filter((d) => d.filename === DIRECTIVES[0] && d.code === undefined)
    expect(unused.map((d) => `${d.line}: ${d.message}`)).toEqual([
      '7: Unused eslint-disable directive (no problems were reported).',
    ])
  })
})
