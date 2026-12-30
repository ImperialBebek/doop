import { room } from './realtime/rooms.ts'
import { createSafetyRouter, requireAndroidTerms } from './accounts/routes/contentSafety.ts'
import { localAgentRouter } from './models/routes/localAgent.ts'
import express from 'express'
import { emptyBodyByDefault, routeErrorAnswer, storableBody } from './http/http.ts'
import { liveActivitiesRouter, logLiveActivityRequests } from './integrations/liveActivities.ts'
import * as imageDescriptions from './assets/imageDescriptions.ts'
import { notificationsRouter } from './accounts/routes/notifications.ts'
import { webhooksRouter } from './integrations/routes/webhooks.ts'
import { fontsRouter } from './assets/routes/fonts.ts'
import { adminRouter } from './accounts/routes/admin.ts'
import { communityRouter } from './canvas/routes/community.ts'
import { automationsRouter } from './integrations/automations.ts'
import { integrationsRouter, relayDesktopCallback } from './integrations/routes/integrations.ts'
import * as workspaces from './workspaces/workspaces.ts'
import { folderRouter } from './workspaces/routes/folders.ts'
import * as billing from './workspaces/billing.ts'
import { mountAgentApi } from './agents/routes/agentApi.ts'
import { observeMcpRequest } from './agents/mcp/diagnostics.ts'
import { mountEditorPublicRoutes, mountEditorSessionRoutes } from './accounts/routes/editorConnect.ts'
import { mountCliPublicRoutes, mountCliSessionRoutes } from './accounts/routes/cliConnect.ts'
import { customAgentsRouter } from './workspaces/routes/customAgents.ts'
import { skillsRouter } from './workspaces/routes/skills.ts'
import { requireSession } from './http/middleware/session.ts'
import { composeFrames } from './http/middleware/frameComposition.ts'
import { mountCanvasLoading } from './http/middleware/canvasLoading.ts'
import { requestOperation } from './http/middleware/operation.ts'
import { canvasRefusal, undoRequest, notSaved, workBudgetRefusal } from './http/middleware/errors.ts'
import { mountHealthRoutes } from './ops/routes/health.ts'
import { mountRelayRoutes } from './ops/routes/relay.ts'
import { mountFrameImageRoutes, mountPublicAssetRoutes, mountCanvasAssetRoutes } from './assets/routes/assets.ts'
import { mountAuthRoutes, mountPublicAccountRoutes } from './accounts/routes/auth.ts'
import { mountWebhookRoutes } from './integrations/routes/incomingWebhooks.ts'
import { mountAgentMcpRoutes, mountMcpConsentRoutes, mountMcpRoutes } from './agents/routes/mcp.ts'
import { mountIngestRoutes, mountSyncRoutes } from './imports/routes/sync.ts'
import { mountMeRoutes } from './accounts/routes/me.ts'
import { mountCanvasResourceRoutes, mountCanvasRoutes } from './canvas/routes/canvases.ts'
import { mountFrameViewRoutes } from './canvas/routes/frameViews.ts'
import { mountAgentSettingsRoutes, mountAgentConnectionRoutes } from './agents/routes/agentSettings.ts'
import { mountCanvasMemberRoutes } from './workspaces/routes/canvasMembers.ts'
import { mountGithubRoutes } from './integrations/routes/github.ts'
import { mountDesignRoutes } from './canvas/routes/designTokens.ts'
import { mountPageRoutes } from './canvas/routes/pages.ts'
import { mountFrameElementRoutes } from './canvas/routes/frameElements.ts'
import { mountFrameEditRoutes, mountFrameHistoryRoutes } from './canvas/routes/frames.ts'
import { mountComponentRoutes } from './canvas/routes/components.ts'
import { mountCommentRoutes } from './canvas/routes/comments.ts'
import { mountImportRoutes } from './imports/routes/imports.ts'
import { mountCardRoutes } from './canvas/routes/cards.ts'
import { mountExportRoutes } from './render/routes/exports.ts'
import { mountStaticRoutes } from './http/routes/static.ts'

/** Register the HTTP routes in dispatch order. Hosted routes are installed by
 * the entry point before mountFallbacks adds static files and error handlers. */
export function createApp(trackRequests: express.RequestHandler): express.Express {
  const app = express()

  /* Railway/Fly terminate TLS in front of us; trust the proxy so req.protocol
     and secure cookies see https, and OAuth metadata echoes the right origin */
  app.set('trust proxy', 1)
  /* Express 5 defaults to the simple query parser; keep Express 4's (qs: `a[b]=1` is an object) */
  app.set('query parser', 'extended')

  app.use(trackRequests)
  app.get('/healthz', (_req, res) => res.json({ ok: true }))

  app.use(requestOperation)
  mountHealthRoutes(app)

  /* Keep compressed relay traffic, raw auth and signed webhooks ahead of the JSON parser. */
  mountRelayRoutes(app)
  mountFrameImageRoutes(app)
  mountPublicAssetRoutes(app)
  mountAuthRoutes(app)
  mountWebhookRoutes(app)

  app.all('/mcp', (req, res, next) => {
    observeMcpRequest(req, res)
    next()
  })
  app.use(express.json({ limit: '10mb' }))
  app.use(emptyBodyByDefault, storableBody)
  mountEditorPublicRoutes(app)
  mountCliPublicRoutes(app)
  /* agent keys, not browser sessions: ahead of the session gate on /api */
  mountAgentApi(app)
  mountAgentMcpRoutes(app)
  mountPublicAccountRoutes(app)
  mountIngestRoutes(app)

  /* an OAuth redirect begun in the desktop app lands in the system browser,
     whose session (if any) is not the app's: relay it back to the app before
     the gate looks at that session (shared/desktopConnect.ts) */
  app.use('/api/integrations/:provider/callback', relayDesktopCallback)
  app.use('/api/live-activities', logLiveActivityRequests)
  mountFrameViewRoutes(app)
  app.use('/api', requireSession)
  mountEditorSessionRoutes(app)
  mountCliSessionRoutes(app)

  app.use('/api', composeFrames)
  app.use(['/api/canvases', '/api/frames', '/api/comments'], requireAndroidTerms)
  mountCanvasLoading(app)
  app.use(
    '/api/safety',
    createSafetyRouter((canvasId, userId) =>
      [...room(canvasId)].some((conn) => !conn.silent && conn.userId === userId),
    ),
  )

  mountMeRoutes(app)
  mountMcpConsentRoutes(app)

  app.use('/api/local-agent', localAgentRouter)
  app.use('/api/image-descriptions', imageDescriptions.imageDescriptionsRouter)
  app.use('/api/notifications', notificationsRouter)
  app.use('/api/webhooks', webhooksRouter)
  app.use('/api/fonts', fontsRouter)
  app.use('/api/agents', customAgentsRouter)
  app.use('/api/skills', skillsRouter)
  mountCanvasResourceRoutes(app)
  app.use('/api/admin', adminRouter)
  app.use('/api/community', communityRouter)
  app.use('/api/automations', automationsRouter)
  app.use('/api/integrations', integrationsRouter)
  app.use('/api/workspaces', workspaces.workspacesRouter)
  app.use('/api/workspaces', folderRouter)
  app.use('/api/live-activities', liveActivitiesRouter)
  app.use('/api/billing', billing.billingRouter)

  mountAgentSettingsRoutes(app)
  mountAgentConnectionRoutes(app)
  mountCanvasRoutes(app)
  mountCanvasMemberRoutes(app)
  mountSyncRoutes(app)
  mountGithubRoutes(app)
  mountDesignRoutes(app)
  mountCanvasAssetRoutes(app)
  mountPageRoutes(app)
  mountFrameEditRoutes(app)
  mountFrameElementRoutes(app)

  mountComponentRoutes(app)
  mountFrameHistoryRoutes(app)
  mountCommentRoutes(app)

  mountImportRoutes(app)
  mountCardRoutes(app)
  mountExportRoutes(app)

  mountMcpRoutes(app)

  return app
}

export function mountFallbacks(app: express.Express): void {
  mountStaticRoutes(app)

  /* after every route: a handler that threw is undone, one whose change was not stored
     answers 503, one that ran out of work budget 422, and whatever is left answers as a
     JSON error (server/http/http.ts) */
  app.use(undoRequest)
  app.use(notSaved)
  app.use(workBudgetRefusal)
  app.use(canvasRefusal)
  app.use(routeErrorAnswer)
}
