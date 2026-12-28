import express from 'express'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { apiRoutes } from '../shared/api/index.ts'
import type { RouteDefinition } from '../shared/api/route.ts'
import { optionalRoutes } from '../shared/optionalExtensions.ts'

/* Every `/api` route the server registers against the definitions in shared/api. They are found
   by walking the routers Express was given, so a route added by hand fails here whatever file it
   is in. */

type Router = { stack: Layer[] }
type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: object }[] } }

/* Express keeps no mount path on a router: it is what `use` was called with */
const mounts = vi.spyOn(express.Router.prototype as { use: (...given: unknown[]) => unknown }, 'use')

const { createApp } = await import('../server/app.ts')
const { extensions } = await import('../server/extensions.ts')

const app = createApp((_req, _res, next) => next())
for (const extension of extensions) await extension.mountAppRoutes?.(app)

interface Registered {
  key: string
  /** registered from its definition, by `routesOn` (server/http/apiRoute.ts) */
  defined: boolean
}

const isRouter = (handler: unknown): handler is Router => typeof handler === 'function' && 'stack' in handler

function routesOf(router: Router, mountedAt = ''): Registered[] {
  const own = router.stack.flatMap(({ route }) =>
    Object.keys(route?.methods ?? {}).map((method) => ({
      key: `${method.toUpperCase()} ${mountedAt}${route!.path}`.replace(/\/$/, ''),
      defined: route!.stack.some(({ handle }) => 'name' in handle && handle.name === 'definedRoute'),
    })),
  )
  const mounted = mounts.mock.calls.flatMap(([path, ...handlers], call) =>
    mounts.mock.contexts[call] === router && typeof path === 'string'
      ? handlers.filter(isRouter).flatMap((handler) => routesOf(handler, mountedAt + path))
      : [],
  )
  return [...own, ...mounted]
}

/* better-auth answers everything under /api/auth itself, and an add-on's routes are its own */
const isOurs = ({ key }: Registered) => {
  const path = key.slice(key.indexOf('/'))
  return /^\/api\/(?!auth\/)/.test(path) && !optionalRoutes.includes(path.replace(/:\w+/g, ':id'))
}
const routes = routesOf(app.router as unknown as Router).filter(isOurs)

/** The routes registered by hand. This list only shrinks: a new route is defined in shared/api.
 *  What is left is the agents' own API (server/agents/routes/agentApi.ts), with its own keys, errors and versions
 *  in headers, and a frame's HTML as the body both ways. */
const BY_HAND: string[] = [
  'POST /api/v1/canvases/:id/frames',
  'GET /api/v1/frames/:id/html',
  'PUT /api/v1/frames/:id/html',
]

describe('the /api routes', () => {
  it('are defined in shared/api, but for those listed here', () => {
    const byHand = routes.filter(({ defined }) => !defined).map(({ key }) => key)
    expect(byHand.sort()).toEqual([...BY_HAND].sort())
  })

  it('are each registered when defined', () => {
    const defined = routes.filter((route) => route.defined).map(({ key }) => key)
    expect(defined.sort()).toEqual(Object.keys(apiRoutes).sort())
  })

  it('take what a JSON Schema can describe, so another client’s models can be made from it', () => {
    const inputs = Object.entries<RouteDefinition>(apiRoutes).flatMap(([key, { query, body }]) =>
      [query, body].flatMap((schema) => (schema ? [[key, schema] as const] : [])),
    )
    expect(inputs.length).toBeGreaterThan(0)
    for (const [key, schema] of inputs) expect(() => z.toJSONSchema(schema, { io: 'input' }), key).not.toThrow()
  })
})
