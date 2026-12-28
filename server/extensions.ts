import type express from 'express'
import type { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { IntegrationsStatus } from '../shared/api/integrations.ts'
import type { Actor, Canvas, Frame } from '../shared/types.ts'
import type { CanvasRole } from '../shared/canvasRole.ts'
import type { PullStep, SlackStep, LinearStep, WatchTrigger } from '../shared/automations.ts'
import type { ToolContext } from './agents/mcp/context.ts'
import type { canvas } from './http/middleware/gates.ts'
import { optionalExtensions, optionalFileExtensions } from './optionalExtensions.ts'
import { linearExtension } from './integrations/linear/extension.ts'
import { posthogExtension } from './integrations/posthog/extension.ts'
import { slackExtension } from './integrations/slack/extension.ts'
import { storybookExtension } from './integrations/storybook/extension.ts'

/**
 * Server extensions: integrations that are removable as a unit. The core
 * never names an integration — it iterates `extensions` and offers each
 * one the hooks below. The dependency rule is one-way: an extension may
 * import anything from the core, the core imports extensions only here.
 *
 * Removing an integration from a build (a fork that must not ship it) is:
 * delete its folder, delete its line in `extensions`, and let the compiler
 * point at anything left — there should be nothing.
 */

/** What a pull step lands besides its summary line: a `brief` every later
 *  agent step reads whole, and a `url` listed among the run's results. */
export interface AutomationPullResult {
  summary: string
  brief?: string
  url?: string
}

/** One reading of a watch trigger: whether it crossed its line, the one
 *  line the run summary opens with, and the full reading for agent steps. */
export interface AutomationWatchReading {
  fired: boolean
  summary: string
  brief?: string
}

/** What an extension's tool answers — the SDK accepts exactly this. */
export interface McpToolResult {
  [key: string]: unknown
  content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]
  isError?: boolean
}

/** Handed to an extension's connect routes.
 *  @public */
export interface ConnectRouteHelpers {
  /** the whole Integrations status object, as the page shows it: what connecting and
   *  disconnecting answer */
  statusFor(userId: string): Promise<IntegrationsStatus>
  /** answer with it, from a route written by hand */
  respondWithStatus(req: express.Request, res: express.Response): Promise<void>
}

/** The query a provider's OAuth redirect carries, string values only. */
export type OAuthCallbackQuery = Record<string, string>

/** An integration that connects through an OAuth round trip. The core owns
 *  the routes (/start, /callback, and /complete for the desktop app, see
 *  shared/desktopConnect.ts); the integration only knows its provider. */
export interface OAuthConnect {
  /** the provider's authorize URL, with a state bound to this user */
  start(userId: string): Promise<string>
  /** finish the round trip for this user, checking the state is theirs;
   *  resolves to the in-app path to land on, carrying success or a
   *  visible reason (`/integrations?<id>=connected`, `?<id>Error=…`) */
  finish(userId: string, query: OAuthCallbackQuery): Promise<string>
}

/** The core's request helpers, handed to an extension's canvas routes. */
export interface CanvasRouteHelpers {
  /** who may call a route that shared/api defines: `on('GET …', canvas('view'), …)` */
  canvas: typeof canvas
  /** for a route written by hand: the canvas when the caller's role covers `need` ('view' to
   *  read or export, 'edit' to change or import into it). It answers the response itself when it refuses */
  requireCanvas(req: express.Request, res: express.Response, canvasId: string, need: CanvasRole): Promise<Canvas | null>
  /** the shared import rate slot (websites, repos, design files alike) */
  takeImportSlot(userId: string): boolean
  /** undo what the request has written so far, before answering a failure itself */
  undoRequest(res: express.Response): void
}

/** The MCP server's per-session helpers, so an extension's tools answer,
 *  attribute and rate-limit exactly like the built-in ones. */
export interface McpToolHelpers {
  /** the connected user's id — undefined for a session without one */
  ownerId?: string
  agentName: z.ZodType<string>
  previewMeta: ToolContext['previewMeta']
  withPreview: ToolContext['withPreview']
  actorFrom(agentName?: string): Actor
  /** the canvas when the connected user's role covers `need` */
  canvasFor(canvasId: string, need: CanvasRole): Promise<Canvas | undefined>
  noCanvas(id: string): McpToolResult
  err(message: string): McpToolResult
  text(data: unknown): McpToolResult
  textWithNudge(data: unknown, nudge: string): McpToolResult
  withFeedback<T extends McpToolResult>(result: T, canvasId: string, actor?: Actor): Promise<T>
  withStatusNudge<T extends McpToolResult>(result: T, canvasId: string, actor?: Actor): Promise<T>
  frameSummary(frame: Frame): Record<string, unknown>
  takeImportSlot(key: string): boolean
}

export function agentConnectionEvent(): string | undefined {
  return extensions.find((extension) => extension.agentConnectionEvent)?.agentConnectionEvent
}

export interface ServerExtension {
  /** URL segment and status key: /api/integrations/<id>/…, status[<id>] */
  id: string
  /** Public, signed provider webhooks; mounted before the JSON/session middleware. */
  webhookRouter?(): express.Router
  /** Install app-wide routes after the API and before static fallbacks. */
  mountAppRoutes?(app: express.Express): Promise<void> | void
  /** Start durable background work after boot hydration. */
  startWorker?(): void
  /** Notify an extension after signup. A notification failure cannot undo the account. */
  onAccountCreated?(user: { id: string; name: string; email: string }, canvasActors: boolean): void | Promise<void>
  /** merged into GET /api/integrations under `id` */
  connectionStatus?(userId: string): Promise<unknown>
  /** the OAuth round trip; the core mounts /start, /callback, /complete */
  oauth?: OAuthConnect
  /** mounted at /api/integrations/<id> (behind the session gate) */
  connectRouter?(helpers: ConnectRouteHelpers): express.Router
  /** A download through the public frame image route, charged per IP. */
  publicFrameExport?: {
    format: string
    contentType: string
    perMinute: number
    description: string
    note: string
    render(frame: Frame): Promise<Buffer>
  }
  /** A download that requires view access to the frame. */
  frameExport?: {
    format: string
    send(frame: Frame, req: express.Request, res: express.Response): Promise<unknown>
  }
  /** Relative to /api/canvases/:id/. Defaults to the extension id. */
  canvasPath?: string
  /** mounted behind the session gate with the canvas already open */
  canvasRouter?(helpers: CanvasRouteHelpers): express.Router
  /** Event name for installations grouping MCP and agent key connections. */
  agentConnectionEvent?: string
  /** tools offered to every connected MCP agent */
  registerMcpTools?(server: McpServer, helpers: McpToolHelpers): void
  /** bullet lines for the agent guide (get_guide) describing the tools */
  mcpGuideLines?: string[]
  /** run this integration's automation pull step; resolves to the run
   *  summary line ("3 new frames (9 already here)"), or to a result that
   *  also carries a brief for later agent steps */
  runAutomationPull?(
    step: Extract<PullStep, { provider: string }>,
    ctx: { ownerId: string; actor: Actor },
  ): Promise<string | AutomationPullResult>
  /** read this integration's watch trigger once (`trigger.type` is the
   *  extension's id); the scheduler asks every `POSTHOG_WATCH_INTERVAL_MS`
   *  and starts a run when the reading fired. Throws `AutomationPullError`
   *  when the owner can fix it with one click. */
  evaluateAutomationWatch?(trigger: WatchTrigger, ctx: { ownerId: string }): Promise<AutomationWatchReading>
  runAutomationAction?(
    step: SlackStep | LinearStep,
    ctx: { ownerId: string; context: string },
  ): Promise<{ summary: string; url?: string }>
}

export const extensions: ServerExtension[] = [
  ...optionalExtensions,
  linearExtension,
  slackExtension,
  posthogExtension,
  storybookExtension,
  ...optionalFileExtensions,
]
