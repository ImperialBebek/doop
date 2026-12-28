import type { z } from 'zod'
import { adminRoutes } from './admin.ts'
import { agentRoutes } from './agents.ts'
import { agentSettingRoutes } from './agentSettings.ts'
import { authRoutes } from './auth.ts'
import { automationRoutes } from './automations.ts'
import { canvasRoutes } from './canvases.ts'
import { cardRoutes } from './cards.ts'
import { commentRoutes } from './comments.ts'
import { communityRoutes } from './community.ts'
import { componentRoutes } from './components.ts'
import { connectRoutes } from './connect.ts'
import { exportRoutes } from './exports.ts'
import { fileRoutes } from './files.ts'
import { folderRoutes } from './folders.ts'
import { frameRoutes } from './frames.ts'
import { githubRoutes } from './github.ts'
import { guidelineRoutes } from './guidelines.ts'
import { importRoutes } from './imports.ts'
import { integrationRoutes } from './integrations.ts'
import { linearRoutes } from './linear.ts'
import { liveActivityRoutes } from './liveActivities.ts'
import { meRoutes } from './me.ts'
import { memberRoutes } from './members.ts'
import { modelAccountRoutes } from './modelAccounts.ts'
import { pageRoutes } from './pages.ts'
import { posthogRoutes } from './posthog.ts'
import { safetyRoutes } from './safety.ts'
import { skillRoutes } from './skills.ts'
import { slackRoutes } from './slack.ts'
import { storybookRoutes } from './storybook.ts'
import { syncRoutes } from './sync.ts'
import { tokenRoutes } from './tokens.ts'
import { webhookRoutes } from './webhooks.ts'
import { workspaceRoutes } from './workspaces.ts'
import type { AnswerOf, InputOf } from './route.ts'

/** Every `/api` route, defined once for both sides (shared/api/route.ts says how). One registered
 *  without a definition fails tests/apiRoutes.test.ts, which lists the few that have none. */
export const apiRoutes = {
  ...adminRoutes,
  ...agentRoutes,
  ...agentSettingRoutes,
  ...authRoutes,
  ...automationRoutes,
  ...canvasRoutes,
  ...cardRoutes,
  ...commentRoutes,
  ...communityRoutes,
  ...componentRoutes,
  ...connectRoutes,
  ...exportRoutes,
  ...fileRoutes,
  ...folderRoutes,
  ...frameRoutes,
  ...githubRoutes,
  ...guidelineRoutes,
  ...importRoutes,
  ...integrationRoutes,
  ...linearRoutes,
  ...liveActivityRoutes,
  ...meRoutes,
  ...memberRoutes,
  ...modelAccountRoutes,
  ...pageRoutes,
  ...posthogRoutes,
  ...safetyRoutes,
  ...skillRoutes,
  ...slackRoutes,
  ...storybookRoutes,
  ...syncRoutes,
  ...tokenRoutes,
  ...webhookRoutes,
  ...workspaceRoutes,
}

/* The browser imports the types below and never the table, which would bring zod into its bundle. */
export type ApiRoutes = typeof apiRoutes
export type ApiRouteKey = keyof ApiRoutes

/** What a route answers. */
export type RouteAnswer<Key extends ApiRouteKey> = AnswerOf<ApiRoutes[Key]>
/** What a caller gives it: the path's parameters by name, with `body` and `query` beside them. */
export type RouteInput<Key extends ApiRouteKey> = InputOf<Key, ApiRoutes[Key]>
/** The body a caller sends it. */
export type RouteBody<Key extends ApiRouteKey> = ApiRoutes[Key] extends { body: z.ZodType }
  ? z.input<ApiRoutes[Key]['body']>
  : never
