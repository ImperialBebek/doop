import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, matchesGlob, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/* Compare just the dependencies that enter the canvas actor bundle. A change to a
   package used only by the app should not require rebuilding the actor. */

type Graph = { roots: string[]; packages: Record<string, { name: string; needs: string[] }> }
const script = '../scripts/actor-sources.mjs'
const { actorSources, bundledGraph, deployedPath, entrypoint, packageCopy, resolveBundled } = (await import(
  /* @vite-ignore */ script
)) as {
  actorSources(): Promise<{ files: string[]; packages: string[] }>
  deployedPath(file: string): string
  entrypoint: string
  bundledGraph(): Promise<Graph>
  packageCopy(file: string): { copy: string; name: string } | undefined
  resolveBundled(lockText: string, graph: Graph, options?: { missing?: 'throw' | 'differs' }): string[]
}

const entry = (id: string) => [id, '', {}, 'sha512-x']
/** A lockfile as Bun writes one: JSON with trailing commas. */
const lock = (packages: Record<string, unknown[]>) =>
  JSON.stringify({ lockfileVersion: 1, packages }, null, 2).replace(/\n(\s*)([}\]])/g, ',\n$1$2')

/* A bundle of: a hoisted package; one that imports a copy of `entities`; a scoped one that
   imports `retry` and a package named like half of another scoped package. Where the
   copies were installed (the graph's keys) is no part of how a lockfile is read. */
const graph: Graph = {
  roots: ['node_modules/plain', 'node_modules/parse5', 'node_modules/@slack/web-api'],
  packages: {
    'node_modules/plain': { name: 'plain', needs: [] },
    'node_modules/parse5': { name: 'parse5', needs: ['node_modules/parse5/node_modules/entities'] },
    'node_modules/parse5/node_modules/entities': { name: 'entities', needs: [] },
    'node_modules/@slack/web-api': {
      name: '@slack/web-api',
      needs: ['node_modules/@slack/web-api/node_modules/retry', 'node_modules/types'],
    },
    'node_modules/@slack/web-api/node_modules/retry': { name: 'retry', needs: [] },
    'node_modules/types': { name: 'types', needs: [] },
  },
}
const base = {
  plain: entry('plain@1.0.0'),
  parse5: entry('parse5@8.0.1'),
  entities: entry('entities@7.0.1'),
  'parse5/entities': entry('entities@8.1.0'),
  '@slack/web-api': entry('@slack/web-api@7.19.0'),
  '@slack/web-api/retry': entry('retry@0.13.1'),
  retry: entry('retry@0.12.0'),
  types: entry('types@1.0.0'),
  /* a real package of that scope, which `types` is not */
  '@slack/types': entry('@slack/types@2.22.0'),
  react: entry('react@18.3.1'),
}

describe('the third-party code in the actor’s bundle, as a lockfile resolves it', () => {
  it('takes a hoisted package’s top entry and a nested one’s nearest, under a plain parent and a scoped one', () => {
    expect(resolveBundled(lock(base), graph)).toEqual([
      '@slack/web-api@7.19.0',
      'entities@8.1.0',
      'parse5@8.0.1',
      'plain@1.0.0',
      'retry@0.13.1',
      'types@1.0.0',
    ])
  })

  it('resolves a saved graph without installing the checkout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doop-actor-lock-'))
    try {
      copyFileSync('scripts/actor-sources.mjs', join(dir, 'actor-sources.mjs'))
      writeFileSync(join(dir, 'bun.lock'), lock(base))
      writeFileSync(join(dir, 'graph.json'), JSON.stringify(graph))
      const output = execFileSync(process.execPath, ['actor-sources.mjs', 'lock', 'bun.lock', 'graph.json'], {
        cwd: dir,
        encoding: 'utf8',
      })
      expect(output.trim().split(/\r?\n/)).toEqual(resolveBundled(lock(base), graph))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ignores every other entry of the lockfile', () => {
    const elsewhere = {
      ...base,
      react: entry('react@19.0.0'),
      '@slack/types': entry('@slack/types@3.0.0'),
      zod: entry('zod@4.0.0'),
    }
    expect(resolveBundled(lock(elsewhere), graph)).toEqual(resolveBundled(lock(base), graph))
  })

  it('answers differently when a nested entry is gone from a lockfile, or one appears', () => {
    /* parse5 no longer nests its own entities: it gets the hoisted one */
    const { 'parse5/entities': _nested, ...hoisted } = base
    expect(resolveBundled(lock(hoisted), graph)).toContain('entities@7.0.1')
    expect(resolveBundled(lock(hoisted), graph)).not.toContain('entities@8.1.0')
    /* the scoped package's own retry goes too, and a nested `types` appears under it */
    const { '@slack/web-api/retry': _retry, ...moved } = { ...base, '@slack/web-api/types': entry('types@2.0.0') }
    expect(resolveBundled(lock(moved), graph)).toEqual([
      '@slack/web-api@7.19.0',
      'entities@8.1.0',
      'parse5@8.0.1',
      'plain@1.0.0',
      'retry@0.12.0',
      'types@2.0.0',
    ])
  })

  it('fails on the bundle’s own lockfile when it cannot resolve a package the bundle holds', () => {
    const { plain: _plain, ...rootless } = base
    expect(() => resolveBundled(lock(rootless), graph)).toThrow(/bundles plain, which this lockfile does not have/)
    const { entities: _top, 'parse5/entities': _nested, ...without } = base
    expect(() => resolveBundled(lock(without), graph)).toThrow(/bundles entities \(imported by parse5\)/)
  })

  it('takes another commit’s lockfile that lacks one for a different bundle, not for an error', () => {
    const { plain: _plain, ...rootless } = base
    const differs = resolveBundled(lock(rootless), graph, { missing: 'differs' })
    expect(differs).toEqual(['not the same bundle: the actor bundles plain, which this lockfile does not have'])
    expect(differs).not.toEqual(resolveBundled(lock(base), graph))
    /* a lockfile that has them all is resolved as ever, and one that cannot be read is still an error */
    expect(resolveBundled(lock(base), graph, { missing: 'differs' })).toEqual(resolveBundled(lock(base), graph))
    expect(() => resolveBundled('not a lockfile', graph, { missing: 'differs' })).toThrow()
  })

  it('tells a bundled file’s copy of a package from where it is installed', () => {
    expect(packageCopy('node_modules/parse5/dist/index.js')).toEqual({ copy: 'node_modules/parse5', name: 'parse5' })
    expect(packageCopy('node_modules/parse5/node_modules/entities/dist/esm/decode.js')).toEqual({
      copy: 'node_modules/parse5/node_modules/entities',
      name: 'entities',
    })
    expect(packageCopy('node_modules/@slack/web-api/node_modules/retry/index.js')).toEqual({
      copy: 'node_modules/@slack/web-api/node_modules/retry',
      name: 'retry',
    })
    expect(packageCopy('node_modules/a/node_modules/@scope/b/x.js')).toEqual({
      copy: 'node_modules/a/node_modules/@scope/b',
      name: '@scope/b',
    })
    /* the project's own files are no package's */
    expect(packageCopy('shared/componentEngine.ts')).toBeUndefined()
  })

  it('is what the bundler takes: the engine’s parsers, and nothing the SDK only lists', async () => {
    const bundled = await bundledGraph()
    const names = Object.values(bundled.packages).map((entry) => entry.name)
    // Verify against the copies esbuild actually loaded, including nested versions.
    const installed = Object.keys(bundled.packages).map((copy) => {
      const pkg = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8')) as { name: string; version: string }
      return `${pkg.name}@${pkg.version}`
    })
    expect(resolveBundled(readFileSync('bun.lock', 'utf8'), bundled)).toEqual([...new Set(installed)].sort())
    expect(names).toEqual(expect.arrayContaining(['parse5', 'entities', 'css-select', 'drizzle-orm', 'zod']))
    /* supplied by the runtime, and what it and the SDK depend on without the actor loading it */
    expect(names.filter((name) => /^(durable-actors|@slack|vite|react)/.test(name))).toEqual([])
    expect(names.length).toBeLessThan(30)
    expect(bundled.roots.map((copy) => bundled.packages[copy]!.name)).toEqual(
      expect.arrayContaining(['parse5', 'css-select', 'zod']),
    )
  })

  it('reads what the actor imports off its entrypoint', async () => {
    const { files, packages } = await actorSources()
    expect(files).toContain('actors/actor.ts')
    expect(files).toContain('shared/componentEngine.ts')
    expect(files).toContain('shared/componentPropertyCommand.ts')
    expect(packages).toEqual(expect.arrayContaining(['parse5', 'durable-actors']))
    /* nothing of the server reaches the actor */
    expect(files.filter((file) => file.startsWith('server/'))).toEqual([])
  })

  it('declares each package it imports at the version bun.lock resolves', async () => {
    /* the actor is deployed with the packages of actors/package.json, not the lockfile's, and the
       deploy refuses one that differs: raise it there along with the root package.json */
    const manifest = JSON.parse(readFileSync('actors/package.json', 'utf8')) as { dependencies: Record<string, string> }
    const { packages } = await actorSources()
    const graph: Graph = {
      roots: packages,
      packages: Object.fromEntries(packages.map((name) => [name, { name, needs: [] }])),
    }
    const declared = packages.map((name) => `${name}@${manifest.dependencies[name]}`).sort()
    expect(declared).toEqual(resolveBundled(readFileSync('bun.lock', 'utf8'), graph))
  })

  it('type-checks the actor from its folder here and from where the deploy stages it', () => {
    const { include } = JSON.parse(readFileSync('actors/tsconfig.json', 'utf8')) as { include: string[] }
    const covers = (file: string) =>
      include.some((pattern) => matchesGlob(file, pattern) || file.startsWith(`${pattern}/`))
    expect(covers(relative('actors', entrypoint))).toBe(true)
    expect(covers(deployedPath(entrypoint))).toBe(true)
  })
})
