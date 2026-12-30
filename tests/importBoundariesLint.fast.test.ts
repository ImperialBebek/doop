import { existsSync } from 'node:fs'
import { readFile, rm, symlink } from 'node:fs/promises'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type Diagnostic, lint, scratchRepo } from './lintHarness.ts'

/**
 * The layer-boundary rules (scripts/lint-import-boundaries.mjs), run the way `bun run lint` runs
 * it: this repo's oxlint.config.ts and oxlint, over probe files laid out like the repo in a scratch
 * directory (tests/lintHarness.ts says why). The probes import files that need not exist; the rule
 * only resolves paths.
 */

const root = path.resolve(import.meta.dirname, '..')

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
  /* and only the types of the route definitions, whose schemas would bring zod into the bundle */
  ['src/lib/routes.ts', "import { apiRoutes } from '../../shared/api'", 1],
  ['src/lib/routeFields.ts', "import { flag } from '../../shared/api/fields.ts'", 1],
  ['src/lib/routePattern.ts', "import { routePattern } from '../../shared/routePattern'", 1],
  ['src/lib/routeTypes.ts', "import type { RouteAnswer } from '../../shared/api'", 0],
  ['server/routes.ts', "import { apiRoutes } from '../shared/api/index.ts'", 0],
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

/** The same for the areas inside server/, with two entries of its own as the list of imports let through. */
const AREA_PROBES: [string, string, number][] = [
  /* an area imports itself and those below it */
  [
    'server/canvas/ok.ts',
    "import { db } from '../db/index.ts'\nimport { env } from '../env.ts'\nimport { store } from './store.ts'\nimport { x } from '../../shared/types.ts'\nimport { z } from 'zod'",
    0,
  ],
  ['server/canvas/up.ts', "import { run } from '../agents/resident.ts'", 1],
  ['server/canvas/frames/deep.ts', "export * from '../../render/screenshot.ts'", 1],
  ['server/canvas/dynamic.ts', "export const load = () => import('../agents/resident.ts')", 1],
  /* a type is gone at run time; `import { type X }` still loads the file */
  ['server/canvas/type.ts', "import type { Run } from '../agents/resident.ts'", 0],
  ['server/canvas/inlineType.ts', "import { type Run } from '../agents/resident.ts'", 1],
  /* routes, middleware and the start-up files stand above every area, and realtime/ is the highest area */
  [
    'server/agents/top.ts',
    "import { a } from './routes/mcp.ts'\nimport { b } from '../http/middleware/session.ts'\nimport { c } from '../realtime/access.ts'\nimport { d } from '../wiring.ts'",
    4,
  ],
  [
    'server/lib/routes/frames.ts',
    "import { run } from '../../agents/resident.ts'\nimport { c } from '../../realtime/access.ts'",
    0,
  ],
  ['server/realtime/ok.ts', "import { run } from '../agents/resident.ts'", 0],
  ['server/realtime/up.ts', "import { a } from '../agents/routes/mcp.ts'", 1],
  /* the settings are read by everyone, so they import from no area above lib/ */
  ['server/envOrigin.ts', "import { store } from './canvas/store.ts'", 1],
  /* every other file has an area */
  ['server/loose.ts', 'export const x = 1', 1],
  ['server/misc/lost.ts', "import { run } from '../agents/resident.ts'", 1],
  /* a folder is an area or it is not, whatever the folders inside it are called */
  ['server/misc/routes/lost.ts', 'export const x = 1', 1],
  ['server/misc/realtime/lost.ts', 'export const x = 1', 1],
  ['server/routes/old.ts', 'export const x = 1', 1],
  ['server/middleware/old.ts', 'export const x = 1', 1],
  ['server/canvas/realtime/nested.ts', "import { run } from '../../agents/resident.ts'", 1],
  ['server/canvas/middleware/nested.ts', "import { run } from '../../agents/resident.ts'", 1],
  /* an import on the list passes, and an entry whose import is gone is asked back */
  ['server/ops/listed.ts', "import { store } from '../canvas/store.ts'", 0],
  ['server/ops/listedAndNew.ts', "import { store } from '../canvas/store.ts'\nimport { d } from '../db/index.ts'", 1],
  ['server/ops/gone.ts', "import type { Store } from '../canvas/store.ts'", 1],
]
const LISTED = `POINTING_UP = {
  'ops/listed': ['canvas/store'],
  'ops/listedAndNew': ['canvas/store'],
  'ops/gone': ['canvas/store'],
}`

/** A rule's reports for the probes, oxlint run from `cwd`. */
const boundaries = (cwd: string) => lint(cwd).filter((d) => d.code === 'boundaries(layers)')

let scratch = ''
let diagnostics: Diagnostic[] = []
let linkedDiagnostics: Diagnostic[] = []
let areaDiagnostics: Diagnostic[] = []

beforeAll(async () => {
  const areas = await readFile(path.join(root, 'scripts/lint-server-areas.mjs'), 'utf8')
  const withOwnList = areas.replace(/POINTING_UP = \{[^]*\n\}/, LISTED)
  scratch = await scratchRepo([...PROBES, ...AREA_PROBES, ['scripts/lint-server-areas.mjs', withOwnList]])
  const dir = path.join(scratch, 'repo')
  diagnostics = boundaries(dir)
  areaDiagnostics = lint(dir).filter((d) => d.code === 'boundaries(server-areas)')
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
    expect(diagnostics.find((d) => d.filename === 'src/lib/routes.ts')?.message).toBe(
      "'../../shared/api' crosses from src/ (the browser app) into shared/api/ (the route definitions). The route definitions hold the schemas the server checks a request with: import their types with `import type`, and call a route by its key (`call`, src/lib/api.ts).",
    )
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

describe('server areas lint rule', () => {
  it.each(AREA_PROBES)('%s: %s', (file, _source, reports) => {
    expect(areaDiagnostics.filter((d) => d.filename === file).map((d) => d.message)).toHaveLength(reports)
  })

  it('says what is wrong and what to do', () => {
    const message = (file: string) => areaDiagnostics.find((d) => d.filename === file)?.message
    expect(message('server/canvas/up.ts')).toBe(
      "'../agents/resident.ts' points up, from canvas/ to agents/. In server/ an area imports only those before it in scripts/lint-server-areas.mjs. Take what this needs as an argument, connect the two in server/wiring.ts, or move the shared piece down.",
    )
    expect(message('server/loose.ts')).toContain('Put this file in the folder of its area')
    expect(message('server/misc/lost.ts')).toContain('server/misc/ is not an area.')
    expect(message('server/misc/routes/lost.ts')).toContain('server/misc/ is not an area.')
    expect(message('server/routes/old.ts')).toContain('server/routes/ is not an area.')
    expect(message('server/ops/listedAndNew.ts')).toContain("'../db/index.ts' points up, from ops/ to db/.")
    expect(message('server/ops/gone.ts')).toContain('This file no longer imports canvas/store')
  })

  it('lets through only imports between files that are there', async () => {
    const areas = (await import(path.join(root, 'scripts/lint-server-areas.mjs'))) as {
      POINTING_UP: Record<string, string[]>
    }
    const names = Object.entries(areas.POINTING_UP).flatMap(([file, imported]) => [file, ...imported])
    expect(names.filter((name) => !existsSync(path.join(root, 'server', `${name}.ts`)))).toEqual([])
  })
})
