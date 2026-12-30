/*
 * Derive analytics labels from known route patterns. User-chosen names can look like static path segments, so
 * guessing from their spelling can leak private data.
 */

import { optionalRoutes } from './optionalExtensions.ts'

const PARAM = ':id'

/** The routes with no definition in shared/api, and the few outside `/api` a report can name. */
export const OTHER_ROUTES: readonly string[] = [
  '/api/auth/admin/ban-user',
  '/api/auth/admin/impersonate-user',
  '/api/auth/admin/stop-impersonating',
  '/api/auth/admin/unban-user',
  '/api/auth/mcp/authorize',
  '/api/v1/canvases/:id/frames',
  '/api/v1/frames/:id/html',
  ...optionalRoutes,
  /* outside /api: agents, public files and the app's own pages */
  '/mcp',
  '/relay',
  '/healthz',
  '/healthz/renderer',
  '/healthz/store',
  '/stripe/webhook',
  '/ingest/:id',
  '/i/:id',
  '/a/:id',
  '/bg/:id',
  '/c/:id',
  '/c/:id/proto',
]

interface RouteNode {
  fixed: Map<string, RouteNode>
  param?: RouteNode
}

const newNode = (): RouteNode => ({ fixed: new Map() })

const isParam = (segment: string) => segment.startsWith(':')

function childOf(node: RouteNode, segment: string): RouteNode {
  if (isParam(segment)) return (node.param ??= newNode())
  let child = node.fixed.get(segment)
  if (!child) {
    child = newNode()
    node.fixed.set(segment, child)
  }
  return child
}

/** Reads a URL's pattern off these routes (paths, with a `:name` for each parameter):
 *  `/api/agents/reviewer?x=1` → `/api/agents/:id`. It takes a path or a whole URL; the origin,
 *  query and fragment are dropped. The pattern has a segment for each of the path's. */
export function routePatterns(routes: readonly string[]): (url: string) => string {
  const tree = newNode()
  const segments = routes.map(segmentsOf)
  for (const route of segments) route.reduce(childOf, tree)
  const words = new Set(segments.flat().filter((segment) => !isParam(segment)))

  return (url) => {
    let node: RouteNode | undefined = tree
    const pattern = segmentsOf(pathOf(url)).map((segment) => {
      const fixed: RouteNode | undefined = node?.fixed.get(segment)
      if (fixed) {
        node = fixed
        return segment
      }
      const offTheList = !node?.param
      node = node?.param
      /* off the list: only the list's own words are known not to be somebody's */
      return offTheList && words.has(segment) ? segment : PARAM
    })
    return `/${pattern.join('/')}`
  }
}

/** A path's segments, empty ones (a doubled or trailing slash) left out. */
export function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '')
}

/** A URL's path: no origin, query or fragment. */
export function pathOf(url: string): string {
  const withoutOrigin = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '')
  return withoutOrigin.split(/[?#]/, 1)[0] ?? ''
}
