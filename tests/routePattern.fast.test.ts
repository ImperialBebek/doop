import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { OTHER_ROUTES } from '../shared/pathPattern.ts'
import { routePattern } from '../shared/routePattern.ts'

/* shared/pathPattern.ts: a path with everything that is not the route's own taken out, so
   failures group by route and nothing a person chose is sent as a route name */

const root = path.resolve(import.meta.dirname, '..')

function sourceFiles(folder: string): string[] {
  return readdirSync(path.join(root, folder), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => path.join(root, folder, file))
}

describe('routePattern', () => {
  it.each([
    ['/api/canvases', '/api/canvases'],
    ['/api/me/onboarding', '/api/me/onboarding'],
    ['/api/canvases/Ab3_xY-9kQ', '/api/canvases/:id'],
    ['/api/canvases/Ab3_xY-9kQ/pages/p1/duplicate', '/api/canvases/:id/pages/:id/duplicate'],
    ['/api/canvases/-b3dxYq9kQ/pages/p1/flow-start', '/api/canvases/:id/pages/:id/flow-start'],
    ['/api/frames/V1StGXR8_Z/versions/1733222400000', '/api/frames/:id/versions/:id'],
    ['/api/canvases/Ab3_xY-9kQ/export.pdf', '/api/canvases/:id/export.pdf'],
    ['/api/workspaces/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b/members', '/api/workspaces/:id/members'],
    ['/api/v1/frames/Ab3_xY-9kQ/html', '/api/v1/frames/:id/html'],
    ['/api/model-account/models', '/api/model-account/models'],
    ['/api/mcp-connections/Claude%20Code', '/api/mcp-connections/:id'],
    ['/api/canvases/Ab3_xY-9kQ/storybook/sources/s1/sync', '/api/canvases/:id/storybook/sources/:id/sync'],
  ])('%s → %s', (asked, pattern) => {
    expect(routePattern(asked)).toBe(pattern)
  })

  /* what a person names is an ordinary lowercase word, so only its place says it is not the route's */
  it.each([
    ['an agent handle', '/api/agents/reviewer', '/api/agents/:id'],
    ['a built-in agent', '/api/agents/builtin/designer', '/api/agents/builtin/:id'],
    ['a token name', '/api/canvases/Ab3_xY-9kQ/tokens/brand-primary', '/api/canvases/:id/tokens/:id'],
    [
      'a guideline name',
      '/api/canvases/Ab3_xY-9kQ/guidelines/voice/history',
      '/api/canvases/:id/guidelines/:id/history',
    ],
    ['a skill handle', '/api/skills/brand-check', '/api/skills/:id'],
    [
      'an all-lowercase id',
      '/api/canvases/abcdefghij/pages/klmnopqrst/duplicate',
      '/api/canvases/:id/pages/:id/duplicate',
    ],
    ['a provider kind', '/api/model-account/custom:acme', '/api/model-account/:id'],
    /* a name that is also one of the routes\' words is still a name where a name goes */
    ['a handle spelled like a route word', '/api/agents/models', '/api/agents/:id'],
    ['a token spelled like a route word', '/api/canvases/duplicate/tokens/pages', '/api/canvases/:id/tokens/:id'],
  ])('takes out %s', (_what, asked, pattern) => {
    expect(routePattern(asked)).toBe(pattern)
  })

  it("fails safe on a path it does not know: only the routes' own words are kept", () => {
    expect(routePattern('/api/agents/reviewer/unlisted-example/weekly')).toBe('/api/agents/:id/:id/:id')
    expect(routePattern('/api/brand-new/reviewer/duplicate')).toBe('/api/:id/:id/duplicate')
    expect(routePattern('/somewhere/else')).toBe('/:id/:id')
    expect(routePattern('/ingest/sk_live_secret')).toBe('/ingest/:id')
  })

  it('drops the query and the fragment, which can carry what a person typed or a secret', () => {
    expect(routePattern('/api/fonts?workspace=Ab3_xY-9kQ')).toBe('/api/fonts')
    expect(routePattern('/api/canvases/Ab3_xY-9kQ/assets?name=Q4%20plan.png#top')).toBe('/api/canvases/:id/assets')
  })

  it('drops the origin of a whole URL', () => {
    expect(routePattern('https://doop.design/api/canvases/Ab3_xY-9kQ?x=1')).toBe('/api/canvases/:id')
    expect(routePattern('http://localhost:4400/api/me')).toBe('/api/me')
  })

  it('reads a path with no segments as the root', () => {
    expect(routePattern('')).toBe('/')
    expect(routePattern('/')).toBe('/')
    expect(routePattern('https://doop.design')).toBe('/')
  })

  it('ignores doubled and trailing slashes', () => {
    expect(routePattern('/api//canvases/Ab3_xY-9kQ/')).toBe('/api/canvases/:id')
  })
})

/* The browser calls a route by its key in shared/api, and reports it by that key. A path it still
   writes out must be on the list instead: a new one that is not fails here, rather than reporting
   its name as `:id`. */
it('has every path the browser writes out', () => {
  const written = sourceFiles('src').flatMap(
    (file) => readFileSync(file, 'utf8').match(/(?<=['"`])\/api\/[^'"`?]*/g) ?? [],
  )
  expect(written).toContain('/api/auth/admin/ban-user')
  expect(written.filter((path) => !OTHER_ROUTES.includes(path))).toEqual([])
})

/* a router's failure is reported under its mount and its route (server/ops/errorReports.ts), so the
   mount's words must be the list's too */
describe('the paths the server mounts routers at', () => {
  const MOUNT = /\.use\(\s*'(\/[^']*)'/g
  const mounts = new Set(
    sourceFiles('server').flatMap((file) => [...readFileSync(file, 'utf8').matchAll(MOUNT)].map((found) => found[1]!)),
  )

  it('finds the mounts in the source', () => {
    expect(mounts).toContain('/api/workspaces')
    expect(mounts).toContain('/api/model-account')
  })

  it('keep their names', () => {
    const expected = (mount: string) => mount.replace(/:[A-Za-z]+/g, ':id')
    const wrong = [...mounts].filter((mount) => routePattern(mount) !== expected(mount))
    expect(wrong).toEqual([])
  })
})
