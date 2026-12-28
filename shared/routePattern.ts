/* A request's path with everything that is not the route's own taken out, so failures of one
   route group together in analytics and nothing a person chose rides along as a route name: no
   canvas or frame id, and no agent handle, token name, guideline name or skill handle either
   (those are ordinary lowercase words, so how a segment looks says nothing).

   The routes are listed below, and a path is read against them by position: a segment the list
   has a fixed word for at that place is kept, any other becomes `:id`. A path the list does not
   know fails safe: from where it leaves the list on, a segment is kept only when it is one of the
   list's own words, so the worst a missing route does is report its name as `:id`.

   The browser's request helper reports with this (src/lib/apiFailures.ts), and the server uses it
   for a path no Express route matched (server/ops/errorReports.ts). A new API path goes in the list:
   tests/routePattern.fast.test.ts reads the paths out of `src/` and the mounts out of `server/` and
   fails for one that is missing. */

import { optionalRoutes } from './optionalExtensions.ts'

const PARAM = ':id'

/** Every route the browser calls, and the few outside `/api` a report can name. */
const ROUTES = [
  '/api/print/profiles',
  '/api/frames/:id/component-property',
  '/api/community/:id/components/:id/preview',
  '/api/canvases/:id/decisions/:id',
  '/api/canvases/:id/decision-capture',
  '/api/canvases/:id/print-colors',
  '/api/canvases/:id/export-print.pdf',
  '/api/canvases/:id/community-components/:id',
  '/api/canvases/:id/actor',
  '/api/account-exists',
  '/api/admin/agent-feedback',
  '/api/admin/canvases',
  '/api/admin/instance-settings',
  '/api/admin/stats',
  '/api/admin/users',
  '/api/admin/workspaces',
  '/api/admin/workspaces/:id/members',
  '/api/agent-allowance',
  '/api/agent-keys',
  '/api/agent-keys/:id',
  '/api/agent-runners',
  '/api/agent-runners/default',
  '/api/agents',
  '/api/agents/:id',
  '/api/agents/builtin',
  '/api/agents/builtin/:id',
  '/api/analytics-config',
  '/api/auth/admin/ban-user',
  '/api/auth/admin/impersonate-user',
  '/api/auth/admin/stop-impersonating',
  '/api/auth/admin/unban-user',
  '/api/auth/mcp/authorize',
  '/api/automations',
  '/api/automations/:id',
  '/api/automations/:id/run',
  '/api/automations/:id/runs',
  '/api/billing/plans',
  '/api/canvases',
  '/api/canvases/:id',
  '/api/canvases/:id/activity',
  '/api/canvases/:id/agents',
  '/api/canvases/:id/assets',
  '/api/canvases/:id/cards',
  '/api/canvases/:id/cards/:id/done',
  '/api/canvases/:id/cards/:id/retry',
  '/api/canvases/:id/cards/:id/stop',
  '/api/canvases/:id/claim',
  '/api/canvases/:id/comments',
  '/api/canvases/:id/component-libraries',
  '/api/canvases/:id/components',
  '/api/canvases/:id/components/:id',
  '/api/canvases/:id/components/:id/preview',
  '/api/canvases/:id/components/:id/restore',
  '/api/canvases/:id/components/:id/revisions',
  '/api/canvases/:id/components/:id/sync',
  '/api/canvases/:id/components/:id/undelete',
  '/api/canvases/:id/components/import',
  '/api/canvases/:id/duplicate',
  '/api/canvases/:id/export.pdf',
  '/api/canvases/:id/folder',
  '/api/canvases/:id/fonts',
  '/api/canvases/:id/frame-statuses',
  '/api/canvases/:id/frames',
  '/api/canvases/:id/github',
  '/api/canvases/:id/github/:id',
  '/api/canvases/:id/github/:id/analyze',
  '/api/canvases/:id/github/:id/import',
  '/api/canvases/:id/github/app/install',
  '/api/canvases/:id/github/app/repos',
  '/api/canvases/:id/github/app/start',
  '/api/canvases/:id/guidelines',
  '/api/canvases/:id/guidelines/:id',
  '/api/canvases/:id/guidelines/:id/history',
  '/api/canvases/:id/guides',
  '/api/canvases/:id/guides/:id',
  '/api/canvases/:id/import',
  '/api/canvases/:id/import/discover',
  '/api/canvases/:id/library',
  '/api/canvases/:id/library/publish',
  '/api/canvases/:id/library/update-consumers',
  '/api/canvases/:id/members',
  '/api/canvases/:id/members/:id',
  '/api/canvases/:id/pages',
  '/api/canvases/:id/pages/:id/background',
  '/api/canvases/:id/pages/:id/duplicate',
  '/api/canvases/:id/pages/:id/flow-start',
  '/api/canvases/:id/people',
  '/api/canvases/:id/proposals/:id',
  '/api/canvases/:id/publish',
  '/api/canvases/:id/skills',
  '/api/canvases/:id/stack',
  '/api/canvases/:id/storybook',
  '/api/canvases/:id/storybook/discover',
  '/api/canvases/:id/storybook/import',
  '/api/canvases/:id/storybook/jobs/:id',
  '/api/canvases/:id/storybook/sources',
  '/api/canvases/:id/storybook/sources/:id',
  '/api/canvases/:id/storybook/sources/:id/sync',
  '/api/canvases/:id/styleguide.md',
  '/api/canvases/:id/sync-flow',
  '/api/canvases/:id/sync-keys',
  '/api/canvases/:id/sync-keys/:id',
  '/api/canvases/:id/thumbnail',
  '/api/canvases/:id/token-themes',
  '/api/canvases/:id/tokens',
  '/api/canvases/:id/tokens/:id',
  '/api/canvases/:id/workspace',
  '/api/cli/connect',
  '/api/cli/device/approve',
  '/api/cli/device/check',
  '/api/cli/device/deny',
  '/api/comments/:id',
  '/api/comments/:id/anchor',
  '/api/comments/:id/replies',
  '/api/comments/:id/resolve',
  '/api/comments/:id/retry',
  '/api/community',
  '/api/community/:id/copy',
  '/api/custom-providers',
  '/api/custom-providers/:id',
  '/api/custom-providers/models',
  '/api/custom-providers/test',
  '/api/desktop/working-canvases',
  '/api/editor/connect',
  '/api/feedback/:id/retry',
  '/api/fonts',
  '/api/fonts/:id',
  '/api/frames',
  '/api/frames/:id',
  '/api/frames/:id/approval',
  '/api/frames/:id/comments',
  '/api/frames/:id/element-id',
  '/api/frames/:id/elements/:id',
  '/api/frames/:id/instances',
  '/api/frames/:id/versions',
  '/api/frames/:id/versions/:id',
  '/api/frames/:id/versions/:id/restore',
  '/api/github/app',
  '/api/home/activity',
  '/api/image-descriptions',
  '/api/image-model',
  '/api/integrations',
  '/api/integrations/:id/complete',
  '/api/integrations/:id/start',
  ...optionalRoutes,
  '/api/canvases/:id/posthog/heatmap',
  '/api/integrations/posthog',
  '/api/integrations/posthog/connect',
  '/api/integrations/posthog/projects',
  '/api/integrations/linear',
  '/api/integrations/linear/teams',
  '/api/integrations/linear/token',
  '/api/integrations/meta',
  '/api/integrations/slack',
  '/api/live-activities',
  '/api/local-agent',
  '/api/local-agent/finish/:id',
  '/api/local-agent/poll',
  '/api/local-agent/stop',
  '/api/locale-config',
  '/api/mcp-connections',
  '/api/mcp-connections/:id',
  '/api/mcp-consent/:id',
  '/api/me',
  '/api/me/avatar',
  '/api/me/events',
  '/api/me/onboarding',
  '/api/model-account',
  '/api/model-account/:id',
  '/api/model-account/anthropic-key',
  '/api/model-account/chatgpt',
  '/api/model-account/chatgpt/authorize',
  '/api/model-account/chatgpt/device',
  '/api/model-account/deepseek-key',
  '/api/model-account/gemini-key',
  '/api/model-account/kimi-code',
  '/api/model-account/kimi-key',
  '/api/model-account/mistral-key',
  '/api/model-account/mistral-sub',
  '/api/model-account/mistral-sub/authorize',
  '/api/model-account/models',
  '/api/model-account/openai-key',
  '/api/model-account/openrouter-key',
  '/api/notifications',
  '/api/oidc-config',
  '/api/product-feedback',
  '/api/skills',
  '/api/skills/:id',
  '/api/tasks/:id',
  '/api/tasks/:id/feedback',
  '/api/v1/canvases/:id/frames',
  '/api/v1/frames/:id/html',
  '/api/webhooks',
  '/api/webhooks/:id',
  '/api/webhooks/:id/rotate',
  '/api/webhooks/:id/test',
  '/api/workspaces',
  '/api/workspaces/:id',
  '/api/workspaces/:id/billing/checkout',
  '/api/workspaces/:id/billing/portal',
  '/api/workspaces/:id/billing/seats',
  '/api/workspaces/:id/billing/sync',
  '/api/workspaces/:id/folders',
  '/api/workspaces/:id/folders/:id',
  '/api/workspaces/:id/folders/:id/grants',
  '/api/workspaces/:id/frame-statuses',
  '/api/workspaces/:id/groups',
  '/api/workspaces/:id/groups/:id',
  '/api/workspaces/:id/groups/:id/members/:id',
  '/api/workspaces/:id/invites/:id',
  '/api/workspaces/:id/libraries',
  '/api/workspaces/:id/members',
  '/api/workspaces/:id/members/:id',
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

const tree = newNode()
const words = new Set<string>()

for (const route of ROUTES) {
  let node = tree
  for (const segment of segmentsOf(route)) {
    if (segment !== PARAM) words.add(segment)
    node = childOf(node, segment)
  }
}

function childOf(node: RouteNode, segment: string): RouteNode {
  if (segment === PARAM) return (node.param ??= newNode())
  let child = node.fixed.get(segment)
  if (!child) {
    child = newNode()
    node.fixed.set(segment, child)
  }
  return child
}

/** `/api/agents/reviewer?x=1` → `/api/agents/:id`. Takes a path or a whole URL; the origin, query
 *  and fragment are dropped. The pattern has a segment for each of the path's. */
export function routePattern(url: string): string {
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

/** A path's segments, empty ones (a doubled or trailing slash) left out. */
export function segmentsOf(path: string): string[] {
  return path.split('/').filter((segment) => segment !== '')
}

/** A URL's path: no origin, query or fragment. */
export function pathOf(url: string): string {
  const withoutOrigin = url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '')
  return withoutOrigin.split(/[?#]/, 1)[0] ?? ''
}
