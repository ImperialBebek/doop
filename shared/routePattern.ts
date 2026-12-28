import { apiRoutes } from './api/index.ts'
import { OTHER_ROUTES, routePatterns } from './pathPattern.ts'

/** The pattern of a path asked of the server, read off every route there is a list of. Not for the
 *  browser: the definitions, and zod with them, would land in its bundle. */
export const routePattern = routePatterns([
  ...OTHER_ROUTES,
  ...Object.keys(apiRoutes).map((key) => key.slice(key.indexOf('/'))),
])
