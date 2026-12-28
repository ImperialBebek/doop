import { rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Diagnostic, lint, scratchRepo } from './lintHarness.ts'

/**
 * The layer-boundary rule (scripts/lint-import-boundaries.mjs), run the way `bun run lint` runs
 * it: this repo's .oxlintrc.json and oxlint, over probe files laid out like the repo in a scratch
 * directory (tests/lintHarness.ts says why). The probes import files that need not exist; the rule
 * only resolves paths.
 */

/** probe file -> its source -> how many imports the rule reports in it */
const PROBES: [string, string, number][] = [
  /* shared/ imports only shared/ and packages */
  ['shared/server.ts', "import { store } from '../server/canvas/store.ts'", 1],
  ['shared/srcTypes.ts', "import type { Frame } from '../src/lib/frames.ts'", 1],
  ['shared/typeImport.ts', "export type Frame = import('../src/lib/frames.ts').Frame", 1],
  ['shared/alias.ts', "import { cn } from '@/lib/utils'", 1],
  ['shared/actor.ts', "import type { ActorFrame } from '../actors/actor.ts'", 1],
  ['shared/generated.ts', "import { actors } from '../generated/actors/index.js'", 1],
  /* and nothing outside the five layers either */
  ['shared/tests.ts', "import { seed } from '../tests/harness.ts'", 1],
  ['shared/cli.ts', "import { run } from '../cli/doop.ts'", 1],
  ['shared/root.ts', "import pkg from '../package.json'", 1],
  ['shared/testsDir.ts', "import { seed } from '../tests'", 1],
  ['shared/ok.ts', "import { createHash } from 'node:crypto'\nimport type { Frame } from './types.ts'", 0],
  /* src/ imports no server code, and only the canvas actor's types */
  ['src/lib/server.ts', "import { env } from '../../server/env.ts'", 1],
  ['src/lib/typeImport.ts', "export type Env = import('../../server/env.ts').Env", 1],
  ['src/pages/dynamic.tsx', "export const load = () => import('../../server/agents/mcp.ts')", 1],
  ['src/lib/actorValue.ts', "import { CanvasActor } from '../../actors/actor'", 1],
  ['src/lib/inlineType.ts', "import { type ActorFrame } from '../../actors/actor'", 1],
  ['src/lib/actorDb.ts', "import { frames } from '../../actors/actor-db/schema'", 1],
  ['src/lib/generated.ts', "import { actors } from '../../generated/actors/index.js'", 1],
  /* a layer's folder itself, as a bundler would load its index */
  ['src/lib/serverDir.ts', "import { app } from '../../server'", 1],
  [
    'src/lib/ok.ts',
    "import type { ActorFrame } from '../../actors/actor'\nimport { open } from './actorFrames.ts'\nimport { x } from '../../shared/types.ts'",
    0,
  ],
  /* actors/ imports only itself and shared/ */
  ['actors/src.ts', "import { cn } from '../src/lib/utils.ts'", 1],
  ['actors/alias.ts', "import { cn } from '@/lib/utils'", 1],
  ['actors/probe.d.ts', "import type { Theme } from '../src/lib/theme.ts'", 1],
  ['actors/actor-db/probe.ts', "import { env } from '../../server/env.ts'", 1],
  ['actors/generated.ts', "import { actors } from '../generated/actors/index.js'", 1],
  /* it is deployed with what it imports, so nothing outside the five layers either */
  ['actors/tests.ts', "import { openSqlite } from '../tests/actorSqlite.ts'", 1],
  ['actors/emails.ts', "import type { Mail } from '../emails/mail.ts'", 1],
  ['actors/root.ts', "import pkg from '../package.json'", 1],
  ['actors/srcDir.ts', "import { app } from '../src'", 1],
  ['actors/up.ts', "import { x } from '..'", 1],
  ['actors/dir.ts', "import { a } from '../actors'\nimport { b } from './actor-db'", 0],
  [
    'actors/ok.ts',
    "import { run } from './actorRuns.ts'\nimport { frames } from './actor-db/schema.ts'\nimport { x } from '../shared/types.ts'",
    0,
  ],
  /* server/ takes only the actor's types */
  ['server/src.ts', "import { cn } from '../src/lib/utils.ts'", 1],
  ['server/srcTypes.ts', "import type { Theme } from '../src/lib/theme.ts'", 1],
  ['server/actorValue.ts', "import { CanvasActor } from '../actors/actor.ts'", 1],
  ['server/reexport.ts', "export * from '../actors/actorRuns.ts'", 1],
  ['server/actorDynamic.ts', "export const load = () => import('../actors/actor.ts')", 1],
  ['server/worker.cjs', "require('../src/lib/utils.js')", 1],
  ['server/srcDir.ts', "import { App } from '../src'", 1],
  /* every module extension TypeScript and Node take is checked */
  ['shared/leak.mts', "import { store } from '../server/canvas/store.ts'", 1],
  ['shared/leak.cts', "import { store } from '../server/canvas/store.ts'", 1],
  ['src/lib/leak.jsx', "import { env } from '../../server/env.ts'", 1],
  ['server/view.tsx', "import { cn } from '../src/lib/utils.ts'", 1],
  /* src/ and server/ may import the folders beside the five */
  ['server/root.ts', "import pkg from '../package.json'\nimport { mail } from '../emails/mail.ts'", 0],
  [
    'server/ok.ts',
    "import type { CanvasActor } from '../actors/actor.ts'\nexport type { ActorFrame } from '../actors/actor.ts'\nexport type Run = import('../actors/actor.ts').RunResult\nimport { actors } from '../generated/actors/index.js'\nimport { x } from '../shared/types.ts'",
    0,
  ],
  /* Only the registration files generated by scripts/register-addons.mjs can reach their counterpart. */
  ['server/direct.ts', "import { run } from '../addons/server/tasks.ts'", 1],
  ['server/directCopy.ts', "export * from '../addons/server/directCopy.ts'", 1],
  ['src/direct.ts', "const load = () => import('../addons/src/tasks')", 1],
  ['src/lib/alias.ts', "import type { Foo } from '@/../addons/src/types'", 1],
  ['shared/direct.ts', "export * from '../addons/shared/tasks.ts'", 1],
  ['actors/optionalX.ts', "export * from '../addons/actors/optionalX.ts'", 1],
  ['server/optionalExtensions.ts', "export * from '../addons/server/optionalExtensions.ts'", 0],
  ['shared/optionalExtensions.ts', "export * from '../addons/shared/optionalExtensions.ts'", 0],
  ['src/integrations/optionalFormats.ts', "export * from '../../addons/src/integrations/optionalFormats.ts'", 0],
  ['src/integrations/optionalMessages.ts', "export * from '../../addons/src/integrations/optionalFormats.ts'", 1],
  /* the rule leaves every other folder alone */
  ['scripts/tool.ts', "import { db } from '../server/db/index.ts'", 0],
  ['tests/actor.test.ts', "import { ActorWriteStore } from '../actors/actorWriteStore.ts'", 0],
]

/** The rule's reports for the probes, oxlint run from `cwd`. */
const boundaries = (cwd: string) => lint(cwd).filter((d) => d.code === 'boundaries(layers)')

let scratch = ''
let diagnostics: Diagnostic[] = []
let linkedDiagnostics: Diagnostic[] = []

beforeAll(async () => {
  scratch = await scratchRepo(PROBES)
  const dir = path.join(scratch, 'repo')
  diagnostics = boundaries(dir)
  /* the same checkout opened through a link (a junction on Windows, which needs no rights) */
  const linked = path.join(scratch, 'linked')
  await symlink(dir, linked, 'junction')
  linkedDiagnostics = boundaries(linked)
}, 60_000)

afterAll(async () => {
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

describe('layer-boundary lint rule', () => {
  it.each(PROBES)('%s: %s', (file, _source, reports) => {
    expect(diagnostics.filter((d) => d.filename === file).map((d) => d.message)).toHaveLength(reports)
  })

  it('says which boundary was crossed and what to do instead', () => {
    expect(diagnostics.find((d) => d.filename === 'server/src.ts')?.message).toBe(
      "'../src/lib/utils.ts' crosses from server/ into src/ (the browser app). server/ does not import the browser app. Move what both sides need into shared/.",
    )
    expect(diagnostics.find((d) => d.filename === 'actors/src.ts')?.message).toBe(
      "'../src/lib/utils.ts' crosses from actors/ (the canvas actor) into src/ (the browser app). The canvas actor is built independently: it imports only actors/, shared/ and packages. Move what it needs into shared/.",
    )
    expect(diagnostics.find((d) => d.filename === 'actors/root.ts')?.message).toBe(
      "'../package.json' crosses from actors/ (the canvas actor) into package.json. The canvas actor is built independently: it imports only actors/, shared/ and packages. Move what it needs into shared/.",
    )
    expect(diagnostics.find((d) => d.filename === 'shared/tests.ts')?.message).toContain('into tests/.')
    expect(diagnostics.find((d) => d.filename === 'shared/testsDir.ts')?.message).toContain('into tests/.')
    expect(diagnostics.find((d) => d.filename === 'actors/up.ts')?.message).toContain('into the repository root.')
    expect(diagnostics.find((d) => d.filename === 'server/actorValue.ts')?.message).toBe(
      "'../actors/actor.ts' crosses from server/ into actors/ (the canvas actor). server/ calls the canvas actor through its generated client (generated/actors) and imports only its types from actors/, with `import type`.",
    )
  })

  it('reports the same through a symlinked checkout', () => {
    /* oxlint lints files in parallel, so the order of its reports varies from run to run */
    const reports = (all: Diagnostic[]) => all.map((d) => `${d.filename}: ${d.message}`).sort()
    expect(reports(linkedDiagnostics)).toEqual(reports(diagnostics))
  })
})
